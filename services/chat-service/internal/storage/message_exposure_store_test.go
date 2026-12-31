package storage_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func TestPGXMessageExposureStore_RecordExposuresReportsWhatTheStatementSaid(t *testing.T) {
	failure := errors.New("connection lost")
	ids := []string{readStateMessageID}
	for _, tc := range []struct {
		name              string
		target            string
		allowed, current  bool
		recorded          bool
		queryErr, wantErr error
	}{
		{name: "new", target: "channel", allowed: true, current: true, recorded: true},
		{name: "duplicate", target: "dm", allowed: true, current: true},
		{name: "context not current", target: "dm", allowed: true, wantErr: domain.ErrExposureContextStale},
		{name: "no access", target: "channel", wantErr: domain.ErrNotFound},
		{name: "failed", target: "dm", queryErr: failure, wantErr: failure},
		{name: "unknown target", target: "user", wantErr: domain.ErrInvalidInput},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock := newMock(t)
			if tc.target != "user" {
				query := mock.ExpectQuery(`INSERT INTO chat\.message_exposure`).WithArgs("ws-1", "user-1", readStateChannelID, ids, "session-1", "context-1")
				if tc.queryErr != nil {
					query.WillReturnError(tc.queryErr)
				} else {
					query.WillReturnRows(pgxmock.NewRows([]string{"allowed", "current", "recorded"}).AddRow(tc.allowed, tc.current, tc.recorded))
				}
			}
			recorded, err := storage.NewPGXMessageExposureStore(mock).RecordExposures(t.Context(), "ws-1", "user-1", "session-1", tc.target, readStateChannelID, "context-1", ids)
			if recorded != tc.recorded || !errors.Is(err, tc.wantErr) {
				t.Fatalf("recorded = %v, err = %v; want %v, %v", recorded, err, tc.recorded, tc.wantErr)
			}
			if err := mock.ExpectationsWereMet(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// Each of the store's listings reports a failed query, a row it cannot read and
// an iteration cut short, instead of answering with less than there is.
func TestPGXMessageExposureStore_ListingsReportFailures(t *testing.T) {
	failure := errors.New("connection lost")
	for name, list := range map[string]struct {
		query   string
		columns []string
		row     []any
		call    func(*storage.PGXMessageExposureStore) (int, error)
	}{
		"contexts": {`exposure_context|access_marks`, []string{"kind", "id", "digest"}, []any{"dm", "d-1", ptr("abc")}, func(s *storage.PGXMessageExposureStore) (int, error) {
			got, err := s.ExposureContexts(t.Context(), "ws-1", "user-1", "session-1")
			return len(got), err
		}},
		"policies": {`read_receipts_mode`, []string{"id", "mode", "names"}, []any{"ws-1", readreceiptpolicy.Direct, false}, func(s *storage.PGXMessageExposureStore) (int, error) {
			got, err := s.ReceiptPolicies(t.Context())
			return len(got), err
		}},
		"conversations": {`message_exposure`, []string{"workspace", "kind", "id", "type"}, []any{"ws-1", "dm", "d-1", "group"}, func(s *storage.PGXMessageExposureStore) (int, error) {
			got, err := s.ExposedConversations(t.Context(), "ws-1")
			return len(got), err
		}},
		"removal": {`remove_deleted_account_exposures`, []string{"workspace", "kind", "id", "type"}, []any{"ws-1", "dm", "d-1", "group"}, func(s *storage.PGXMessageExposureStore) (int, error) {
			got, err := s.RemoveDeletedAccountExposures(t.Context(), "user-1")
			return len(got), err
		}},
	} {
		good := func() *pgxmock.Rows { return pgxmock.NewRows(list.columns).AddRow(list.row...) }
		for _, tc := range []struct {
			name    string
			prepare func(*pgxmock.ExpectedQuery)
			want    int
			fails   bool
		}{
			{"rows", func(q *pgxmock.ExpectedQuery) { q.WillReturnRows(good()) }, 1, false},
			{"query", func(q *pgxmock.ExpectedQuery) { q.WillReturnError(failure) }, 0, true},
			{"scan", func(q *pgxmock.ExpectedQuery) {
				q.WillReturnRows(pgxmock.NewRows(list.columns).AddRow([]any{1, 2, 3, 4}[:len(list.columns)]...))
			}, 0, true},
			{"iteration", func(q *pgxmock.ExpectedQuery) { q.WillReturnRows(good().RowError(1, failure).AddRow(list.row...)) }, 0, true},
		} {
			t.Run(name+"/"+tc.name, func(t *testing.T) {
				mock := newMock(t)
				query := mock.ExpectQuery(list.query)
				switch name {
				case "contexts":
					query.WithArgs("ws-1", "user-1", "session-1")
				case "conversations":
					query.WithArgs("ws-1")
				case "removal":
					query.WithArgs("user-1", pgxmock.AnyArg())
				}
				tc.prepare(query)
				if got, err := list.call(storage.NewPGXMessageExposureStore(mock)); got != tc.want || (err != nil) != tc.fails {
					t.Fatalf("%d entries, err = %v", got, err)
				}
			})
		}
	}
}

func TestPGXMessageExposureStore_RemovalTellsARefusalFromAFailure(t *testing.T) {
	failure := errors.New("connection lost")
	for _, tc := range []struct{ got, want error }{{&pgconn.PgError{Code: "55000"}, domain.ErrAccountNotDeleted}, {failure, failure}} {
		mock := newMock(t)
		mock.ExpectQuery(`remove_deleted_account_exposures`).WithArgs("user-1", pgxmock.AnyArg()).WillReturnError(tc.got)
		mock.ExpectQuery(`message_exposure`).WithArgs("user-1").WillReturnError(tc.got)
		store := storage.NewPGXMessageExposureStore(mock)
		if _, err := store.RemoveDeletedAccountExposures(t.Context(), "user-1"); !errors.Is(err, tc.want) {
			t.Fatalf("%v: %v", tc.got, err)
		}
		if found, err := store.HasExposures(t.Context(), "user-1"); found || !errors.Is(err, tc.got) {
			t.Fatalf("%v: found = %v (%v)", tc.got, found, err)
		}
	}
}
