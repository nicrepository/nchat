package storage_test

import (
	"errors"
	"testing"

	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func TestPGXMessageExposureStore_RecordExposuresReportsWhatTheStatementSaid(t *testing.T) {
	failure := errors.New("connection lost")
	ids := []string{readStateMessageID}
	for _, tc := range []struct {
		name              string
		target            string
		allowed, recorded bool
		queryErr, wantErr error
	}{
		{name: "new", target: "channel", allowed: true, recorded: true},
		{name: "duplicate", target: "dm", allowed: true},
		{name: "no access", target: "channel", wantErr: domain.ErrNotFound},
		{name: "failed", target: "dm", queryErr: failure, wantErr: failure},
		{name: "unknown target", target: "user", wantErr: domain.ErrInvalidInput},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock := newMock(t)
			if tc.target != "user" {
				query := mock.ExpectQuery(`INSERT INTO chat\.message_exposure`).WithArgs("ws-1", "user-1", readStateChannelID, ids)
				if tc.queryErr != nil {
					query.WillReturnError(tc.queryErr)
				} else {
					query.WillReturnRows(pgxmock.NewRows([]string{"allowed", "recorded"}).AddRow(tc.allowed, tc.recorded))
				}
			}
			recorded, err := storage.NewPGXMessageExposureStore(mock).RecordExposures(t.Context(), "ws-1", "user-1", tc.target, readStateChannelID, ids)
			if recorded != tc.recorded || !errors.Is(err, tc.wantErr) {
				t.Fatalf("recorded = %v, err = %v; want %v, %v", recorded, err, tc.recorded, tc.wantErr)
			}
			if err := mock.ExpectationsWereMet(); err != nil {
				t.Fatal(err)
			}
		})
	}
}
