package storage_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Historical eligibility end to end (issue #1226, P3): the sidebar that hands out
// the context, the endpoint that spends it and the table, with the code that
// really revokes and readmits where the service has it.

// Every cut of access_context_postgres_test.go, as the client meets it. What it
// had pending is refused while it is out and after it is back, however it learned
// of it or not, and what was recorded before stays.
func TestMessageSequencePostgreSQL_EligibilityOverEveryRevocation(t *testing.T) {
	forEachExposureTarget(t, func(t *testing.T, w exposureWorld) {
		w.send(t, 1, 40)
		e := newExposureEndpoint(t, w)
		e.requirePost(t, "before any", http.StatusNoContent, exposureSession, w.id, e.sidebarContext(t, exposureSession), sequenceID(1))
		recorded, next := []int64{1}, 2
		for _, r := range accessCuts {
			if r.onlyFor != nil && !slices.Contains(r.onlyFor, w.name) {
				continue
			}
			t.Run(r.name, func(t *testing.T) {
				for next%10 == 5 { // The reader's own.
					next++
				}
				e, id := exposureEndpoint{exposureWorld: w, router: e.router, signals: e.signals}, sequenceID(next)
				scope := []any{w.id, sequenceUser2, sequenceW}
				pending := e.sidebarContext(t, exposureSession)
				sequenceExec(t, w.owner, accessCutScope+r.cut, scope...)
				want := http.StatusConflict
				switch {
				case r.name == "account suspended" || r.name == "account deleted and restored":
					want = http.StatusUnauthorized
				case r.name == "workspace disabled" || r.lost:
					want = http.StatusNotFound
				}
				e.requirePost(t, "while revoked", want, exposureSession, w.id, pending, id)
				sequenceExec(t, w.owner, accessCutScope+r.restore, scope...)
				e.requirePost(t, "back, with what was pending", http.StatusConflict, exposureSession, w.id, pending, id)
				w.requireExposed(t, "history", recorded)
				e.requirePost(t, "back, shown again", http.StatusNoContent, exposureSession, w.id, e.sidebarContext(t, exposureSession), id)
				recorded = append(recorded, int64(next))
				w.requireExposed(t, "shown again", recorded)
				next++
			})
		}
	})
}

// Joining credits nothing by itself. The history the newcomer may read counts as
// they are shown it, message by message.
func TestMessageSequencePostgreSQL_EligibilityOfANewMember(t *testing.T) {
	for _, target := range []exposureTarget{exposureTargets[2], exposureTargets[3]} {
		t.Run(target.name, func(t *testing.T) {
			w := newExposureWorld(t, target)
			table, column := "chat.channel_members", "channel_id"
			if w.kind == storage.ConversationReadTargetDM {
				table, column = "chat.dm_members", "conversation_id"
			}
			sequenceExec(t, w.owner, `DELETE FROM `+table+` WHERE `+column+` = $1 AND user_id = $2`, w.id, sequenceUser2)
			w.send(t, 1, 9)
			e := newExposureEndpoint(t, w)
			if got := e.sidebarContext(t, exposureSession); got != "" {
				t.Fatalf("a context %q before joining", got)
			}
			sequenceExec(t, w.owner, `INSERT INTO `+table+`(`+column+`,user_id) VALUES($1,$2)`, w.id, sequenceUser2)
			// The first sidebar seeds a read state, and a mark-all moves it to the end.
			accessContext := e.sidebarContext(t, exposureSession)
			if _, err := storage.NewPGXConversationReadStateStore(sequencePool(t, w.dsn)).
				MarkRead(t.Context(), sequenceW, sequenceUser2, w.kind, w.id, nil, nil, true); err != nil {
				t.Fatal(err)
			}
			w.requireExposed(t, "joined, seeded and marked as read", nil)
			e.requirePost(t, "history from before", http.StatusNoContent, exposureSession, w.id, accessContext, sequenceID(3))
			w.requireExposed(t, "only what was shown", []int64{3})
		})
	}
}

// Removed by an administrator and brought back by a mention, both by the service's
// own code: the mention reactivates the row without touching joined_at.
func TestMessageSequencePostgreSQL_EligibilityAfterRemovalAndMention(t *testing.T) {
	for _, target := range []exposureTarget{exposureTargets[2], exposureTargets[3]} {
		t.Run(target.name, func(t *testing.T) {
			w := newExposureWorld(t, target)
			w.send(t, 1, 4)
			e, pool := newExposureEndpoint(t, w), sequencePool(t, w.dsn)
			pending := e.sidebarContext(t, exposureSession)
			e.requirePost(t, "as a member", http.StatusNoContent, exposureSession, w.id, pending, sequenceID(1))

			mention := storage.CreateMessageInput{WorkspaceID: sequenceW, SenderID: sequenceUser,
				BodyText: "@Two", BodyFormat: domain.MessageBodyFormatV3, MentionedUserIDs: []string{sequenceUser2}}
			var err error
			if w.kind == storage.ConversationReadTargetDM {
				mention.DMConversationID = w.id
				_, err = storage.NewPGXDMStore(pool).RemoveGroupParticipant(t.Context(), sequenceW, w.id, sequenceUser, sequenceUser2)
			} else {
				mention.ChannelID = w.id
				_, err = storage.NewPGXMemberStore(pool).RemoveChannelMemberByAdmin(t.Context(), sequenceW, w.id, sequenceUser, sequenceUser2)
			}
			if err != nil {
				t.Fatal(err)
			}
			e.requirePost(t, "removed", http.StatusNotFound, exposureSession, w.id, pending, sequenceID(2))
			w.requireExposed(t, "removal keeps what was seen", []int64{1})

			message, err := storage.NewPGXMessageStore(pool).CreateMessage(t.Context(), mention)
			if err != nil || !slices.Equal(message.AutoAddedMemberIDs, []string{sequenceUser2}) {
				t.Fatalf("mention = %v (%v)", message.AutoAddedMemberIDs, err)
			}
			e.requirePost(t, "back, with what was pending", http.StatusConflict, exposureSession, w.id, pending, sequenceID(2))
			e.requirePost(t, "back, shown again", http.StatusNoContent, exposureSession, w.id, e.sidebarContext(t, exposureSession), sequenceID(3))
			w.requireExposed(t, "both periods, and nothing between", []int64{1, 3})
		})
	}
}
