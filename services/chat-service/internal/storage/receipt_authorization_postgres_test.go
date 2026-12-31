package storage_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The authorization #1224 and #1225 will query through (issue #1226, P6), with
// the plainest SELECT each could append. sequenceUser wrote what sequenceUser2
// and a third reader were shown.

const (
	receiptAuthorSession = "02000000-0000-0000-0000-000000000026"
	receiptReader3       = "02000000-0000-0000-0000-000000000027"
)

type receiptWorld struct{ exposureWorld }

// newReceiptWorld shows message 1 to both readers and 2 to sequenceUser2 alone,
// or to them alone where the conversation has no room for a third.
func newReceiptWorld(t *testing.T, target exposureTarget) receiptWorld {
	t.Helper()
	w := receiptWorld{newExposureWorld(t, target)}
	sequenceExec(t, w.owner, fmt.Sprintf(`
		UPDATE auth.users SET email = 'dois@example.test', full_name = 'Leitora Dois', avatar_url = '/avatars/2' WHERE id = '%[1]s';
		INSERT INTO auth.users(id,email,display_name) VALUES('%[2]s','tres@example.test','Leitor Três');
		INSERT INTO auth.user_sessions(id,user_id) VALUES('%[3]s','%[4]s');
		INSERT INTO chat.workspace_members(workspace_id,user_id) VALUES('%[5]s','%[2]s');
		INSERT INTO chat.channel_members(channel_id,user_id) VALUES('%[6]s','%[2]s');
		INSERT INTO chat.dm_members(conversation_id,user_id) VALUES('%[7]s','%[2]s');
		UPDATE chat.workspaces SET read_receipts_reader_names = true WHERE id = '%[5]s'`,
		sequenceUser2, receiptReader3, receiptAuthorSession, sequenceUser, sequenceW, exposurePrivate, sequenceDM))
	w.send(t, 1, 5)
	w.expose(t, "the reader", true, sequenceID(1), sequenceID(2))
	if w.id != exposureDirect {
		sequenceExec(t, w.app, `INSERT INTO chat.message_exposure(workspace_id,`+w.column+`,block,user_id,bits)
			VALUES($1,$2,0,$3,set_bit(repeat('0',256)::bit(256),1,1))`, sequenceW, w.id, receiptReader3)
	}
	return w
}

func (w receiptWorld) query(t *testing.T, workspace, user, session, id, sql string) string {
	t.Helper()
	ctes, err := storage.ReceiptCTEs(w.kind)
	if err != nil {
		t.Fatal(err)
	}
	var got string
	if err := w.app.QueryRow(t.Context(), ctes+sql, workspace, user, id, append(span(1, 20), sequenceID(999)), session).Scan(&got); err != nil {
		t.Fatal(err)
	}
	return got
}

const (
	countReceipts = ` SELECT COALESCE(string_agg(n, ' ' ORDER BY n), '') FROM (
		SELECT right(message_id::text, 2) || '=' || count(*) AS n FROM receipt_exposures GROUP BY message_id) x`
	nameReaders = ` SELECT COALESCE(string_agg(DISTINCT display_name COLLATE "C", ', ' ORDER BY display_name COLLATE "C"), '') FROM receipt_readers`
)

// asAuthor is what the author is answered now: the counts, and the names.
func (w receiptWorld) asAuthor(t *testing.T) (counts, names string) {
	t.Helper()
	return w.query(t, sequenceW, sequenceUser, receiptAuthorSession, w.id, countReceipts),
		w.query(t, sequenceW, sequenceUser, receiptAuthorSession, w.id, nameReaders)
}

func (w receiptWorld) require(t *testing.T, what, wantCounts, wantNames string) {
	t.Helper()
	if counts, names := w.asAuthor(t); counts != wantCounts || names != wantNames {
		t.Fatalf("%s: counts %q, names %q; want %q, %q", what, counts, names, wantCounts, wantNames)
	}
}

// whole is the answer while nobody left and the policy is the widest.
func (w receiptWorld) whole() (counts, names string) {
	if w.id == exposureDirect {
		return "01=1 02=1", "Leitora Dois"
	}
	return "01=2 02=1", "Leitor Três, Leitora Dois"
}

func forEachReceiptTarget(t *testing.T, test func(t *testing.T, w receiptWorld)) {
	t.Helper()
	for _, target := range exposureTargets {
		t.Run(target.name, func(t *testing.T) { test(t, newReceiptWorld(t, target)) })
	}
}

func TestReceiptCTEsRefusesAnUnknownTarget(t *testing.T) {
	if _, err := storage.ReceiptCTEs("user"); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatal(err)
	}
}

func TestMessageSequencePostgreSQL_ReceiptsAreTheAuthorsAlone(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		counts, names := w.whole()
		w.require(t, "the author", counts, names)
		// Every role of the workspace, and the platform's: none is looked at.
		for _, role := range []string{"owner", "admin", "moderator", "member"} {
			sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = $2 WHERE user_id = $1`, sequenceUser2, role)
			if got := w.query(t, sequenceW, sequenceUser2, exposureSession, w.id, countReceipts); got != "" {
				t.Fatalf("a reader who is %s counts %q", role, got)
			}
		}
		outsider := sequenceID(72)
		sequenceExec(t, w.owner, `INSERT INTO auth.users(id) VALUES($1)`, outsider)
		sequenceExec(t, w.owner, `INSERT INTO auth.user_sessions(id,user_id) VALUES($1,$1)`, outsider)
		const access = ` SELECT EXISTS(SELECT 1 FROM authorized)::text || EXISTS(SELECT 1 FROM receipt_conversation)::text || (SELECT count(*) FROM receipt_exposures) || (SELECT count(*) FROM receipt_readers)`
		for what, try := range map[string][5]string{
			"an outsider":             {sequenceW, outsider, outsider, w.id, "falsefalse00"},
			"another workspace":       {sequenceW2, sequenceUser, receiptAuthorSession, w.id, "falsefalse00"},
			"no such conversation":    {sequenceW, sequenceUser, receiptAuthorSession, sequenceID(73), "falsefalse00"},
			"somebody else's session": {sequenceW, sequenceUser, exposureSession, w.id, "truefalse00"},
			"no such session":         {sequenceW, sequenceUser, sequenceID(74), w.id, "truefalse00"},
		} {
			if got := w.query(t, try[0], try[1], try[2], try[3], access); got != try[4] {
				t.Errorf("%s: %s, want %s", what, got, try[4])
			}
		}
	})
}

// The author's own access and session are the ones of this instant.
func TestMessageSequencePostgreSQL_ReceiptsNeedTheAuthorsAccessNow(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		counts, names := w.whole()
		// Ownership rules keep an owner from leaving; the author becomes a member.
		cuts := map[string][2]string{
			"suspended in the workspace": {`UPDATE chat.workspace_members SET status = 'suspended' WHERE user_id = $1 AND workspace_id = '` + sequenceW + `'`,
				`UPDATE chat.workspace_members SET status = 'active' WHERE user_id = $1`},
			"account suspended": {`UPDATE auth.users SET status = 'suspended' WHERE id = $1`, `UPDATE auth.users SET status = 'active' WHERE id = $1`},
			"account deleted":   {`UPDATE auth.users SET deleted_at = now() WHERE id = $1`, `UPDATE auth.users SET deleted_at = NULL WHERE id = $1`},
			"session revoked":   {`UPDATE auth.user_sessions SET revoked_at = now() WHERE user_id = $1`, `UPDATE auth.user_sessions SET revoked_at = NULL WHERE user_id = $1`},
		}
		if w.id == exposurePrivate {
			cuts["removed from the channel"] = [2]string{`DELETE FROM chat.channel_members WHERE channel_id = '` + w.id + `' AND user_id = $1`,
				`INSERT INTO chat.channel_members(channel_id,user_id) VALUES('` + w.id + `',$1)`}
		}
		if w.kind == storage.ConversationReadTargetDM {
			cuts["left"] = [2]string{`UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = '` + w.id + `' AND user_id = $1`,
				`UPDATE chat.dm_members SET status = 'active', left_at = NULL WHERE conversation_id = '` + w.id + `' AND user_id = $1`}
		}
		for what, cut := range cuts {
			sequenceExec(t, w.owner, cut[0], sequenceUser)
			w.require(t, what, "", "")
			sequenceExec(t, w.owner, cut[1], sequenceUser)
			w.require(t, "back from: "+what, counts, names)
		}
	})
}

func TestMessageSequencePostgreSQL_ReceiptsFollowThePolicy(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		counts, names := w.whole()
		conversation := w.conversationType()
		for _, mode := range readreceiptpolicy.Modes {
			for _, listed := range []bool{false, true} {
				policy := readreceiptpolicy.Policy{Mode: mode, ReaderNames: listed}
				sequenceExec(t, w.owner, `UPDATE chat.workspaces SET read_receipts_mode = $2, read_receipts_reader_names = $3 WHERE id = $1`, sequenceW, string(mode), listed)
				wantCounts, wantNames := "", ""
				if mode.Allows(conversation) {
					wantCounts = counts
				}
				// A direct conversation names its reader whatever the switch says.
				if policy.AllowsReaderNames(conversation) || conversation == readreceiptpolicy.ConversationDirect && mode.Allows(conversation) {
					wantNames = names
				}
				w.require(t, fmt.Sprintf("%+v", policy), wantCounts, wantNames)
			}
		}
	})
}

// Decision T-7: whoever saw the message keeps counting; the name is there only
// while its owner could open the conversation themselves.
func TestMessageSequencePostgreSQL_FormerReadersCountWithoutAName(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		counts, names := w.whole()
		others := strings.TrimSuffix(strings.TrimSuffix(names, "Leitora Dois"), ", ")
		for _, cut := range accessCuts {
			if cut.onlyFor != nil && !slices.Contains(cut.onlyFor, w.name) {
				continue
			}
			account := strings.HasPrefix(cut.name, "account")
			if !cut.lost && !account || strings.HasPrefix(cut.name, "channel archived") || cut.name == "DM archived" || cut.name == "workspace disabled" {
				continue // The reader still reads it, or nobody does.
			}
			scope := []any{w.id, sequenceUser2, sequenceW}
			sequenceExec(t, w.owner, accessCutScope+cut.cut, scope...)
			w.require(t, cut.name, counts, others)
			sequenceExec(t, w.owner, accessCutScope+cut.restore, scope...)
			w.require(t, "back from: "+cut.name, counts, names)
		}
		// Gone for good: neither, once the removal is over.
		sequenceExec(t, w.owner, deleteForGood, sequenceUser2)
		w.require(t, "being deleted", counts, others)
		if _, err := w.store.RemoveDeletedAccountExposures(t.Context(), sequenceUser2); err != nil {
			t.Fatal(err)
		}
		if others == "" {
			w.require(t, "deleted", "", "")
		} else {
			w.require(t, "deleted", "01=1", others)
		}
	})
}

// A public channel is read by role: without a row of membership a member is
// named, and a guest, who does need one, is not.
func TestMessageSequencePostgreSQL_PublicChannelReadersNeedNoMembership(t *testing.T) {
	w := newReceiptWorld(t, exposureTargets[1])
	counts, names := w.whole()
	sequenceExec(t, w.owner, `DELETE FROM chat.channel_members WHERE channel_id = $1 AND user_id = $2`, w.id, sequenceUser2)
	w.require(t, "a member without a row", counts, names)
	w.expose(t, "and still collects", true, sequenceID(3))
	sequenceExec(t, w.owner, `UPDATE chat.workspace_members SET role = 'guest' WHERE user_id = $1`, sequenceUser2)
	w.require(t, "a guest without one", counts+" 03=1", "Leitor Três")
}

func TestMessageSequencePostgreSQL_ReceiptsOnlyOfOrdinaryActiveMessages(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		counts, _ := w.whole()
		// Bits nobody should be able to consult: a system event of the author's, a
		// message of the reader's own, and one of the author on their own message.
		sequenceExec(t, w.app, `INSERT INTO chat.messages(id,workspace_id,`+w.column+`,sender_id,kind,event_type,event_payload)
			VALUES($1,$2,$3,$4,'system','conversation_member_left','{}')`, sequenceID(6), sequenceW, w.id, sequenceUser)
		sequenceExec(t, w.owner, `UPDATE chat.message_exposure SET exposed_min = NULL`)
		sequenceExec(t, w.owner, `UPDATE chat.message_exposure SET bits = set_bit(set_bit(bits, 5, 1), 6, 1) WHERE user_id = $1`, sequenceUser2)
		sequenceExec(t, w.app, `INSERT INTO chat.message_exposure(workspace_id,`+w.column+`,block,user_id,bits)
			VALUES($1,$2,0,$3,set_bit(repeat('0',256)::bit(256),1,1))`, sequenceW, w.id, sequenceUser)
		got, _ := w.asAuthor(t)
		if got != counts {
			t.Fatalf("counts %q, want %q", got, counts)
		}
		// T-8: the bit stays, the receipt cannot be consulted.
		sequenceExec(t, w.app, `UPDATE chat.messages SET status = 'deleted', deleted_at = now() WHERE id = $1`, sequenceID(1))
		w.require(t, "a deleted message", "02=1", "Leitora Dois")
		sequenceScalar(t, w.app, `SELECT get_bit(bits, 1) FROM chat.message_exposure WHERE user_id = $1`, 1, sequenceUser2)
	})
}

// What the listing offers is a name, an avatar and, in a direct conversation
// alone, the minute. The rest of the account is not there to be selected.
func TestMessageSequencePostgreSQL_ReadersCarryNoOtherIdentity(t *testing.T) {
	forEachReceiptTarget(t, func(t *testing.T, w receiptWorld) {
		row := w.query(t, sequenceW, sequenceUser, receiptAuthorSession, w.id,
			` SELECT to_jsonb(r)::text FROM receipt_readers r WHERE reader_id = '`+sequenceUser2+`' AND right(message_id::text, 1) = '1'`)
		for _, private := range []string{"@", exposureSession, "status", "session", "email"} {
			if strings.Contains(row, private) {
				t.Errorf("%s: carries %q", row, private)
			}
		}
		if !strings.Contains(row, `"display_name": "Leitora Dois"`) || !strings.Contains(row, `"avatar_url": "/avatars/2"`) ||
			strings.Contains(row, `"exposed_min": null`) != (w.id != exposureDirect) {
			t.Errorf("unexpected reader %s", row)
		}
	})
}
