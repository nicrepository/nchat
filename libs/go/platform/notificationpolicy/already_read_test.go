package notificationpolicy_test

import (
	"testing"

	"github.com/nicrepository/nchat/libs/go/platform/notificationevent"
	"github.com/nicrepository/nchat/libs/go/platform/notificationpolicy"
)

// A message the recipient has already read — on another device, before the push
// was evaluated — calls for attention nowhere.
func TestEvaluateAlreadyRead(t *testing.T) {
	read := func(c *notificationpolicy.Context) { c.AlreadyRead = true }
	run(t, []policyCase{
		{
			name: "the push for a message read on another device is withdrawn",
			mutate: func(c *notificationpolicy.Context) {
				read(c)
				c.Presence = notificationpolicy.PresenceUnknown
				c.WebPushAvailable = true
			},
			wantChannel: nothing,
			wantReasons: []notificationpolicy.Reason{notificationpolicy.ReasonAlreadyRead},
		},
		{
			name: "a high-priority mention already read is silent too",
			mutate: func(c *notificationpolicy.Context) {
				read(c)
				c.EventType = notificationevent.EventTypeMention
				c.Priority = notificationevent.PriorityHigh
			},
			wantChannel: nothing,
			wantReasons: []notificationpolicy.Reason{notificationpolicy.ReasonAlreadyRead},
		},
	})
}
