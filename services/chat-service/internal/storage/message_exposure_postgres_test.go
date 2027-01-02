package storage_test

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Individual message exposure (issue #1364, migration 000086) on the #1216
// fixture: real migrations, sequencing activated by the operator's script, the
// store running as the runtime role. sequenceUser2 reads what sequenceUser sends.

const (
	exposurePrivate = "02000000-0000-0000-0000-000000000021"
	exposureDirect  = "02000000-0000-0000-0000-000000000022"
	exposureSession = "02000000-0000-0000-0000-000000000023"
	exposureDown    = "000086_message_exposure.down.sql"
	// exposedBits lists the sequences one reader has a bit for in one conversation.
	exposedBits = `SELECT COALESCE(array_agg((block << 8) + i ORDER BY block, i), '{}') FROM chat.message_exposure, generate_series(0, 255) i
		WHERE user_id = $1 AND COALESCE(channel_id, dm_conversation_id) = $2 AND get_bit(bits, i) = 1`
)

type exposureTarget struct{ name, kind, id, column string }

var exposureTargets = []exposureTarget{
	{"general channel", storage.ConversationReadTargetChannel, sequenceC, "channel_id"},
	{"public channel", storage.ConversationReadTargetChannel, sequenceD, "channel_id"},
	{"private channel", storage.ConversationReadTargetChannel, exposurePrivate, "channel_id"},
	{"group", storage.ConversationReadTargetDM, sequenceDM, "dm_conversation_id"},
	{"direct", storage.ConversationReadTargetDM, exposureDirect, "dm_conversation_id"},
}

type exposureWorld struct {
	exposureTarget
	dsn        string
	owner, app *pgx.Conn
	store      *storage.PGXMessageExposureStore
}

func newExposureWorld(t *testing.T, target exposureTarget) exposureWorld {
	t.Helper()
	dsn, owner, app := sequenceActivated(t)
	sequenceExec(t, owner, fmt.Sprintf(`
		INSERT INTO chat.channels(id,workspace_id,slug,display_name,type) VALUES('%[1]s','%[3]s','priv','Priv','private');
		INSERT INTO chat.channel_members(channel_id,user_id) VALUES('%[1]s','%[4]s'),('%[1]s','%[5]s');
		INSERT INTO chat.dm_conversations(id,workspace_id,type,direct_pair_key,created_by) VALUES('%[2]s','%[3]s','direct','%[4]s:%[5]s','%[4]s');
		INSERT INTO chat.dm_members(conversation_id,user_id) VALUES('%[2]s','%[4]s'),('%[2]s','%[5]s');`,
		exposurePrivate, exposureDirect, sequenceW, sequenceUser, sequenceUser2))
	openReceipts(t, owner)
	return exposureWorld{target, dsn, owner, app, storage.NewPGXMessageExposureStore(sequencePool(t, dsn))}
}

// openReceipts gives the reader a session and the workspace its widest policy, with
// the collection gate open and everybody told: what these tests are about begins
// there. The gate itself is exposure_gate_postgres_test.go's.
func openReceipts(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	openCollection(t, conn)
	sequenceExec(t, conn, `INSERT INTO auth.user_sessions(id,user_id) VALUES($1,$2)`, exposureSession, sequenceUser2)
	sequenceExec(t, conn, `UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE id = $1`, sequenceW)
}

// context is what the reader's sidebar would carry for the conversation now.
func (w exposureWorld) context(t *testing.T) string {
	t.Helper()
	contexts, err := w.store.ExposureContexts(t.Context(), sequenceW, sequenceUser2, exposureSession)
	if err != nil {
		t.Fatal(err)
	}
	return contexts[w.kind+"\x00"+w.id]
}

func (w exposureWorld) record(t *testing.T, accessContext string, ids ...string) (bool, error) {
	t.Helper()
	return w.store.RecordExposures(t.Context(), sequenceW, sequenceUser2, exposureSession, w.kind, w.id, accessContext, ids)
}

func forEachExposureTarget(t *testing.T, test func(t *testing.T, w exposureWorld)) {
	t.Helper()
	for _, target := range exposureTargets {
		t.Run(target.name, func(t *testing.T) { test(t, newExposureWorld(t, target)) })
	}
}

// send publishes messages from to through (sequences follow, from 1 on an empty
// conversation). The reader wrote those whose number ends in 5.
func (w exposureWorld) send(t *testing.T, from, to int) {
	t.Helper()
	sequenceExec(t, w.app, `INSERT INTO chat.messages(id,workspace_id,`+w.column+`,sender_id,body_text,created_at)
		SELECT ('02000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, $1, $2, CASE WHEN n % 10 = 5 THEN $3 ELSE $4 END::uuid,
		       'fixture', '2025-01-01'::timestamptz + n * interval '1 second'
		FROM generate_series($5::int, $6::int) g(n) ORDER BY g.n`, sequenceW, w.id, sequenceUser2, sequenceUser, from, to)
}

func span(from, to int) []string {
	var ids []string
	for n := from; n <= to; n++ {
		ids = append(ids, sequenceID(n))
	}
	return ids
}

// foreign lists the sequences in the spans that somebody else wrote.
func foreign(spans ...[2]int64) []int64 {
	seqs := []int64{}
	for _, s := range spans {
		for n := s[0]; n <= s[1]; n++ {
			if n%10 != 5 {
				seqs = append(seqs, n)
			}
		}
	}
	return seqs
}

func (w exposureWorld) expose(t *testing.T, what string, want bool, ids ...string) {
	t.Helper()
	recorded, err := w.record(t, w.context(t), ids...)
	if err != nil || recorded != want {
		t.Fatalf("%s: recorded = %v (%v), want %v", what, recorded, err, want)
	}
}

func (w exposureWorld) requireRefused(t *testing.T, what, workspace, user, target string, ids ...string) {
	t.Helper()
	before := w.fingerprint(t)
	recorded, err := w.store.RecordExposures(t.Context(), workspace, user, exposureSession, w.kind, target, w.context(t), ids)
	if recorded || !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("%s: recorded = %v, err = %v, want ErrNotFound", what, recorded, err)
	}
	if after := w.fingerprint(t); after != before {
		t.Fatalf("%s: a refused write changed the table", what)
	}
}

func (w exposureWorld) requireExposed(t *testing.T, what string, want []int64) {
	t.Helper()
	var got []int64
	if err := w.app.QueryRow(t.Context(), exposedBits, sequenceUser2, w.id).Scan(&got); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	if len(got) != len(want) || len(want) > 0 && !reflect.DeepEqual(got, want) {
		t.Fatalf("%s: exposed %v, want %v", what, got, want)
	}
}

// fingerprint covers the values and the row versions: a repeat may change neither.
func (w exposureWorld) fingerprint(t *testing.T) string {
	t.Helper()
	var sum string
	if err := w.app.QueryRow(t.Context(), `SELECT COALESCE(md5(string_agg(e::text || xmin::text || ctid::text, '' ORDER BY e::text)), '')
		FROM chat.message_exposure e`).Scan(&sum); err != nil {
		t.Fatal(err)
	}
	return sum
}

// ── What becomes an exposure ────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ExposureKeepsGapsAndRepeatsNothing(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 600)
		w.expose(t, "nothing named", false)
		w.expose(t, "two spans", true, append(span(1, 40), span(98, 100)...)...)
		want := foreign([2]int64{1, 40}, [2]int64{98, 100})
		w.requireExposed(t, "41 to 97 are not credited", want)

		before := w.fingerprint(t)
		w.expose(t, "a repeat with duplicates", false, append(span(1, 40), span(1, 40)...)...)
		w.expose(t, "only the reader's own", false, sequenceID(45), sequenceID(55))
		if w.fingerprint(t) != before {
			t.Fatal("a repeat wrote a new row version")
		}
		// Both sides of a block boundary, in one statement.
		w.expose(t, "the block boundary", true, span(254, 258)...)
		w.requireExposed(t, "across blocks", append(want, foreign([2]int64{254, 258})...))
		sequenceScalar(t, w.app, `SELECT string_agg(block::text, ',' ORDER BY block) FROM chat.message_exposure`, "0,1")
		sequenceScalar(t, w.app, `SELECT bool_and(workspace_id = $1 AND user_id = $2) FROM chat.message_exposure`, true, sequenceW, sequenceUser2)
	})
}

func TestMessageSequencePostgreSQL_ExposureIgnoresWhatIsNotEligible(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		other := exposureTargets[0]
		if other.id == w.id {
			other = exposureTargets[1]
		}
		elsewhere := w
		elsewhere.exposureTarget = other
		elsewhere.send(t, 11, 11)
		sequenceExpectInsert(t, w.app, 12, sequenceW2, sequenceC2, 1)
		sequenceExec(t, w.app, `UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE id = $1`, sequenceID(2))
		sequenceExec(t, w.app, `INSERT INTO chat.messages(id,workspace_id,`+w.column+`,sender_id,kind,event_type,event_payload)
			VALUES($1,$2,$3,$4,'system','conversation_member_left','{}')`, sequenceID(13), sequenceW, w.id, sequenceUser)
		w.expose(t, "deleted, system, elsewhere, other workspace, nobody's", false,
			sequenceID(2), sequenceID(11), sequenceID(12), sequenceID(13), sequenceID(999))
		w.expose(t, "one of them eligible", true, sequenceID(2), sequenceID(3), sequenceID(11), sequenceID(12), sequenceID(999))
		w.requireExposed(t, "only the eligible one", []int64{3})
	})
}

// A message without a sequence cannot be recorded; once the backfill numbers
// history below zero it can, blocks and bits included.
func TestMessageSequencePostgreSQL_ExposureOfHistory(t *testing.T) {
	dsn, owner := sequenceSetup(t)
	app := sequenceConnection(t, dsn, "nchat_app")
	w := exposureWorld{exposureTargets[0], dsn, owner, app, storage.NewPGXMessageExposureStore(sequencePool(t, dsn))}
	w.send(t, 1, 300)
	sequenceMigrateUp(t, owner)
	sequenceExec(t, owner, sequenceActivation(t))
	openReceipts(t, owner)
	w.expose(t, "not numbered", false, span(1, 300)...)
	sequenceScalar(t, owner, "SELECT message_sequence_private.backfill_batch($1,$2,NULL,2000)", 300, sequenceW, sequenceC)
	w.send(t, 301, 302)
	// 300 is -1 and 1 is -300: -257 | -256 is a block boundary, and so is -1 | 1.
	w.expose(t, "across zero", true, sequenceID(44), sequenceID(45), sequenceID(46), sequenceID(300), sequenceID(301))
	w.requireExposed(t, "negative sequences", []int64{-257, -255, -1, 1})
	sequenceScalar(t, app, `SELECT string_agg(block::text, ',' ORDER BY block) FROM chat.message_exposure`, "-2,-1,0")
}

// The timeline's instants run against the publication order: seeing the older of
// two messages, numbered after the newer, credits that one alone.
func TestMessageSequencePostgreSQL_ExposureIsNotAPrefixOfAnyOrder(t *testing.T) {
	forEachSeqConversation(t, 0, func(t *testing.T, u unreadWorld) {
		openReceipts(t, u.app)
		u.send(t, u.app, 1, "2025-01-09")
		u.send(t, u.app, 2, "2025-01-01")
		w := exposureWorld{exposureTarget: exposureTarget{"", u.kind, u.id, u.column}, app: u.app, store: storage.NewPGXMessageExposureStore(sequencePool(t, u.dsn))}
		w.expose(t, "the late one", true, sequenceID(2))
		w.requireExposed(t, "the late one alone", []int64{2})
	})
}

// ── Independence from the cumulative cursor, unread and acknowledgement ─────

func TestMessageSequencePostgreSQL_ExposureAndTheReadClaimsAreIndependent(t *testing.T) {
	forEachSeqConversation(t, 9, func(t *testing.T, u unreadWorld) {
		w := exposureWorld{exposureTarget: exposureTarget{"", u.kind, u.id, u.column}, app: u.app, store: storage.NewPGXMessageExposureStore(sequencePool(t, u.dsn))}
		openReceipts(t, u.app)
		u.read(t, 0, nil)
		w.requireExposed(t, "a mark-all is not an exposure", nil)
		claim := u.row(t)
		w.expose(t, "below the cursor", true, sequenceID(3), sequenceID(4))
		requireSameClaim(t, "an exposure moves no claim", u.row(t), claim)

		before := w.fingerprint(t)
		if state := u.unread(t, 3); state.UnreadEpoch != 1 {
			t.Fatalf("unread_epoch = %d, want 1", state.UnreadEpoch)
		}
		if w.fingerprint(t) != before {
			t.Fatal("a mark-as-unread touched the exposures")
		}
		w.requireExposed(t, "a mark-as-unread keeps the receipts", []int64{3, 4})
		sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_acknowledgements`, int64(0))
	})
}

// ── Authorization ───────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ExposureNeedsAccessNow(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 9)
		w.expose(t, "a member", true, sequenceID(1))
		ids := span(1, 9)
		w.requireRefused(t, "another workspace's name", sequenceW2, sequenceUser2, w.id, ids...)
		w.requireRefused(t, "a stranger", sequenceW, sequenceID(77), w.id, ids...)
		w.requireRefused(t, "no such conversation", sequenceW, sequenceUser2, sequenceID(78), ids...)

		sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET status = 'suspended' WHERE user_id = $1`, sequenceUser2)
		w.requireRefused(t, "a suspended member", sequenceW, sequenceUser2, w.id, ids...)
		sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET status = 'active' WHERE user_id = $1`, sequenceUser2)

		// Leaving and coming back: what was seen stays, nothing sent meanwhile is
		// credited until it is shown. What was pending from before the absence is
		// access_context_postgres_test.go's.
		leave, rejoin := "", ""
		switch {
		case w.id == exposurePrivate:
			leave, rejoin = `DELETE FROM chat.channel_members WHERE channel_id = $1 AND user_id = $2`, `INSERT INTO chat.channel_members(channel_id,user_id) VALUES($1,$2)`
		case w.kind == storage.ConversationReadTargetDM:
			leave = `UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = $1 AND user_id = $2`
			rejoin = `UPDATE chat.dm_members SET status = 'active', left_at = NULL WHERE conversation_id = $1 AND user_id = $2`
		default:
			return // A public channel is readable by role: there is no leaving it.
		}
		sequenceExec(t, w.owner, leave, w.id, sequenceUser2)
		w.requireRefused(t, "after leaving", sequenceW, sequenceUser2, w.id, ids...)
		w.send(t, 10, 12)
		sequenceExec(t, w.owner, rejoin, w.id, sequenceUser2)
		w.requireExposed(t, "the first period stays", []int64{1})
		w.expose(t, "back again", true, sequenceID(12))
		w.requireExposed(t, "only what was shown", []int64{1, 12})
	})
}

func TestMessageSequencePostgreSQL_ExposureOfAGuestFollowsTheirChannels(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[1])
	w.send(t, 1, 2)
	// Members are in every public channel (000056), and keep that as guests.
	sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = 'guest' WHERE user_id = $1`, sequenceUser2)
	sequenceExec(t, w.owner, `DELETE FROM chat.channel_members WHERE channel_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	w.requireRefused(t, "a guest outside the channel", sequenceW, sequenceUser2, w.id, sequenceID(1))
	sequenceExec(t, w.owner, `INSERT INTO chat.channel_members(channel_id,user_id) VALUES($1,$2)`, w.id, sequenceUser2)
	w.expose(t, "a guest of the channel", true, sequenceID(1))
}

// ── The minute ──────────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ExposureMinuteIsTheOneTheInstantFallsIn(t *testing.T) {
	_, owner := sequenceSetup(t)
	for instant, want := range map[string]int{
		"1970-01-01 00:00:59.999999+00": 0,
		"1970-01-01 00:01:00+00":        1,
		"2026-12-30 10:08:00+00":        29_977_088,
		"2026-12-30 10:08:29.5+00":      29_977_088,
		"2026-12-30 10:08:30+00":        29_977_088,
		"2026-12-30 10:08:59.999999+00": 29_977_088,
	} {
		sequenceScalar(t, owner, "SELECT "+storage.ExportExposureMinute("'"+instant+"'::timestamptz"), want)
	}
}

func TestMessageSequencePostgreSQL_ExposureMinutesOnlyInDirectConversations(t *testing.T) {
	now := "SELECT " + storage.ExportExposureMinute("clock_timestamp()")
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 4)
		var from, to int
		if err := w.app.QueryRow(t.Context(), now).Scan(&from); err != nil {
			t.Fatal(err)
		}
		w.expose(t, "first", true, sequenceID(1), sequenceID(2))
		if err := w.app.QueryRow(t.Context(), now).Scan(&to); err != nil {
			t.Fatal(err)
		}
		if w.id != exposureDirect {
			w.expose(t, "second", true, sequenceID(3))
			sequenceScalar(t, w.app, `SELECT bool_and(exposed_min IS NULL) FROM chat.message_exposure`, true)
			return
		}
		sequenceScalar(t, w.app, `SELECT exposed_min[2] = exposed_min[3] AND exposed_min[2] BETWEEN $1 AND $2 FROM chat.message_exposure`, true, from, to)

		// As if recorded at other minutes, one of them ahead of today's clock: a
		// repeat keeps both, alone or beside a new message.
		sequenceExec(t, w.owner, `UPDATE chat.message_exposure SET exposed_min[2] = 100, exposed_min[3] = 2000000000`)
		w.expose(t, "a repeat", false, sequenceID(1), sequenceID(2))
		w.expose(t, "a repeat beside a new one", true, sequenceID(1), sequenceID(2), sequenceID(3))
		sequenceScalar(t, w.app, `SELECT exposed_min[2] = 100 AND exposed_min[3] = 2000000000 AND exposed_min[4] >= $1 AND exposed_min[5] IS NULL
			FROM chat.message_exposure`, true, from)
	})
}

// ── Concurrency ─────────────────────────────────────────────────────────────

// Eight tabs of one reader, each naming ids of three blocks in an order of its
// own: the union is complete and nobody deadlocks.
func TestMessageSequencePostgreSQL_ConcurrentExposuresKeepTheUnion(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		const total, tabs = 768, 8
		w.send(t, 1, total)
		accessContext := w.context(t)
		var wg sync.WaitGroup
		failures := make(chan error, tabs)
		for tab := range tabs {
			wg.Go(func() {
				for n := tab; n < total; n += tabs {
					ids := []string{sequenceID(n + 1), sequenceID((n+256)%total + 1), sequenceID((n+512)%total + 1)}
					rand.Shuffle(len(ids), func(i, j int) { ids[i], ids[j] = ids[j], ids[i] })
					if _, err := w.record(t, accessContext, ids...); err != nil {
						failures <- err
						return
					}
				}
			})
		}
		wg.Wait()
		close(failures)
		for err := range failures {
			t.Fatal(err)
		}
		w.requireExposed(t, "the union", foreign([2]int64{1, total}))
	})
}

// A writer waiting for another's row unions with what that one committed, and
// reports the outcome against it: the same message is new for only one of them.
func TestMessageSequencePostgreSQL_AWaitingExposureSeesWhatWasCommitted(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[4])
	w.send(t, 1, 600)
	w.expose(t, "rows of blocks 0 and 2", true, sequenceID(1), sequenceID(600))
	monitor := sequenceConnection(t, w.dsn, "")
	for _, tc := range []struct {
		name string
		ids  []string
		want bool
	}{{"the same bit", []string{sequenceID(2)}, false}, {"another bit", []string{sequenceID(4)}, true}} {
		holder := sequenceConnection(t, w.dsn, "nchat_app")
		sequenceExec(t, holder, "BEGIN")
		sequenceExec(t, holder, `UPDATE chat.message_exposure SET bits = set_bit(bits, 2, 1), exposed_min[3] = COALESCE(exposed_min[3], 7) WHERE block = 0`)
		type answer struct {
			recorded bool
			err      error
		}
		answers, accessContext := make(chan answer, 1), w.context(t)
		go func() {
			recorded, err := w.record(t, accessContext, tc.ids...)
			answers <- answer{recorded, err}
		}()
		sequenceWaitUntil(t, monitor, "the exposure waiting for the row",
			"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", holder.PgConn().PID())
		sequenceExec(t, holder, "COMMIT")
		if got := <-answers; got.err != nil || got.recorded != tc.want {
			t.Fatalf("%s: recorded = %v (%v), want %v", tc.name, got.recorded, got.err, tc.want)
		}
	}
	w.requireExposed(t, "the union", []int64{1, 2, 4, 600})
	sequenceScalar(t, w.app, `SELECT exposed_min[3] FROM chat.message_exposure WHERE block = 0`, 7)
}

// Blocks are locked in ascending order whatever the order of the ids: a writer
// stopped at block 0 holds nothing of block 2 yet.
func TestMessageSequencePostgreSQL_ExposureLocksBlocksInOrder(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[2])
	w.send(t, 1, 600)
	w.expose(t, "rows of blocks 0 and 2", true, sequenceID(1), sequenceID(600))
	monitor, holder := sequenceConnection(t, w.dsn, ""), sequenceConnection(t, w.dsn, "nchat_app")
	sequenceExec(t, holder, "BEGIN")
	sequenceExec(t, holder, `SELECT 1 FROM chat.message_exposure WHERE block = 0 FOR UPDATE`)
	done, accessContext := make(chan error, 1), w.context(t)
	go func() {
		_, err := w.record(t, accessContext, sequenceID(599), sequenceID(2))
		done <- err
	}()
	sequenceWaitUntil(t, monitor, "the exposure waiting for block 0",
		"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))", holder.PgConn().PID())
	sequenceExec(t, holder, `SELECT 1 FROM chat.message_exposure WHERE block = 2 FOR UPDATE NOWAIT`)
	sequenceExec(t, holder, "COMMIT")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	w.requireExposed(t, "both blocks", []int64{1, 2, 599, 600})
}

// ── Migration 000086 ────────────────────────────────────────────────────────

func TestMessageSequencePostgreSQL_ExposureTableRefusesInconsistentRows(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[4])
	const (
		insert = `INSERT INTO chat.message_exposure(workspace_id,channel_id,dm_conversation_id,block,user_id,bits,exposed_min)
			VALUES($1,$2,$3,$4,$5,CASE WHEN $6::int IS NULL THEN repeat('0',256)::bit(256) ELSE set_bit(repeat('0',256)::bit(256),$6,1) END,`
		none    = `NULL)`
		matched = `array_fill(NULL::int,ARRAY[1]) || 5 || array_fill(NULL::int,ARRAY[254]))`
	)
	channel, direct, foreignChannel := ptr(sequenceC), ptr(exposureDirect), ptr(sequenceC2)
	const maxBlock = int64(1)<<55 - 1
	bit := ptr(1)
	// It would leave most of these out in silence before a constraint saw them.
	sequenceExec(t, w.owner, `ALTER TABLE chat.message_exposure DISABLE TRIGGER message_exposure_collection_gate`)
	for _, tc := range []struct {
		name        string
		channel, dm *string
		block       int64
		bit         *int
		minutes     string
		constraint  string
	}{
		{"both targets", channel, direct, 0, bit, none, "message_exposure_one_target_check"},
		{"no target", nil, nil, 0, bit, none, "message_exposure_one_target_check"},
		{"a channel of another workspace", foreignChannel, nil, 0, bit, none, "message_exposure_channel_fkey"},
		{"no such DM", nil, ptr(sequenceID(1)), 0, bit, none, "message_exposure_dm_fkey"},
		{"no bit", channel, nil, 0, nil, none, "message_exposure_bits_check"},
		{"a block past bigint", channel, nil, maxBlock + 1, bit, none, "message_exposure_block_check"},
		{"minutes in a channel", channel, nil, 0, bit, matched, "message_exposure_minutes_check"},
		{"a minute without its bit", nil, direct, 0, ptr(2), matched, "message_exposure_minutes_check"},
		{"a bit without its minute", nil, direct, 0, bit, `array_fill(NULL::int,ARRAY[256]))`, "message_exposure_minutes_check"},
		{"too few minutes", nil, direct, 0, bit, `ARRAY[NULL,5])`, "message_exposure_minutes_check"},
		{"empty minutes", nil, direct, 0, bit, `'{}')`, "message_exposure_minutes_check"},
		{"shifted minutes", nil, direct, 0, bit, `array_fill(5,ARRAY[256],ARRAY[0]))`, "message_exposure_minutes_check"},
		{"the lowest block", channel, nil, -maxBlock - 1, bit, none, ""},
		{"the highest block", channel, nil, maxBlock, bit, none, ""},
		{"a direct row", nil, direct, 0, bit, matched, ""},
		{"the same reader and block again", nil, direct, 0, bit, matched, "message_exposure_dm_uidx"},
		{"the same in a channel", channel, nil, maxBlock, bit, none, "message_exposure_channel_uidx"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := w.app.Exec(t.Context(), insert+tc.minutes, sequenceW, tc.channel, tc.dm, tc.block, sequenceUser2, tc.bit)
			if tc.constraint == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			requirePostgresConstraint(t, err, tc.constraint)
		})
	}
	// Gone with the conversation.
	sequenceExec(t, w.owner, `DELETE FROM chat.dm_conversations WHERE id = $1`, exposureDirect)
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure WHERE dm_conversation_id IS NOT NULL`, int64(0))
}

// The migration fabricates nothing from read claims that exist, goes down while
// empty, and refuses to once it holds a receipt, leaving it and message_seq alone.
func TestMessageSequencePostgreSQL_ExposureMigrationKeepsReceipts(t *testing.T) {
	w := newExposureWorld(t, exposureTargets[0])
	w.send(t, 1, 9)
	requireMarkSeq(t, readSeqStore(t, w.dsn), "")
	down, up := readChatMigration(t, exposureDown), readChatMigration(t, strings.Replace(exposureDown, ".down.", ".up.", 1))
	_, rest, _ := strings.Cut(down, "-- @guard\n")
	guard, _, found := strings.Cut(rest, "-- @end-guard\n")
	if !found {
		t.Fatal("the down of 000086 lost its guard markers: a refusal would leave it dirty")
	}
	w.withoutGate(t, func() {
		sequenceExec(t, w.owner, readChatMigration(t, exposureRemovalDown))
		sequenceExec(t, w.owner, guard)
		sequenceExec(t, w.owner, down)
		sequenceScalar(t, w.owner, `SELECT to_regclass('chat.message_exposure') IS NULL AND NOT EXISTS (
			SELECT 1 FROM pg_proc WHERE proname = 'message_exposure_minutes_match')`, true)
		sequenceExec(t, w.owner, up)
		sequenceExec(t, w.owner, readChatMigration(t, strings.Replace(exposureRemovalDown, ".down.", ".up.", 1)))
	})
	sequenceExec(t, w.owner, sequenceScript(t, "grant-runtime.sql"))
	sequenceScalar(t, w.app, `SELECT count(*) FROM chat.message_exposure`, int64(0))
	sequenceScalar(t, w.app, `SELECT read_seq FROM chat.conversation_read_state`, int64(9))

	w.expose(t, "a receipt", true, sequenceID(3))
	before := w.fingerprint(t)
	for name, sql := range map[string]string{"guard": guard, "down": down} {
		_, err := w.owner.Exec(t.Context(), sql)
		if message, _ := sequenceRejection(t, err, "55000"); !strings.Contains(message, "000086 does not go down") {
			t.Fatalf("%s: %s", name, message)
		}
		sequenceExec(t, w.owner, "ROLLBACK")
	}
	if w.fingerprint(t) != before {
		t.Fatal("a refused down changed the receipts")
	}
	// The number the bit refers to cannot be reassigned, not even by the owner.
	for _, sql := range []string{`UPDATE chat.messages SET message_seq = 900 WHERE message_seq = 3`, `UPDATE chat.messages SET message_seq = NULL WHERE message_seq = 3`} {
		_, err := w.owner.Exec(t.Context(), sql)
		sequenceError(t, err, "42501")
	}
	// The runtime writes rows and owns nothing.
	for _, sql := range []string{"TRUNCATE chat.message_exposure", "DROP TABLE chat.message_exposure", "ALTER TABLE chat.message_exposure DROP CONSTRAINT message_exposure_bits_check"} {
		_, err := w.app.Exec(t.Context(), sql)
		sequenceError(t, err, "42501")
	}
	sequenceScalar(t, w.owner, `SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE oid = 'chat.message_exposure'::regclass`, "nchat_migrator")
}
