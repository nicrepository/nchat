package service

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1367: what the service decides. The store's SQL is covered against
// PostgreSQL in storage.

type fakeScheduledStore struct {
	storage.ScheduledMessageStore
	created   []storage.CreateScheduledInput
	due       []domain.ScheduledMessage
	completed []string
	failed    map[string]string
	inactive  bool
	lost      bool
	current   domain.ScheduledMessage
	getErr    error
	updated   []storage.UpdateScheduledInput
	claims    int
}

func (f *fakeScheduledStore) RenewScheduled(context.Context, string, string, time.Duration) (bool, error) {
	return !f.lost, nil
}

func (f *fakeScheduledStore) SenderActive(context.Context, string) (bool, error) {
	return !f.inactive, nil
}

func (f *fakeScheduledStore) CreateScheduled(_ context.Context, in storage.CreateScheduledInput) (domain.ScheduledMessage, error) {
	f.created = append(f.created, in)
	return domain.ScheduledMessage{ID: "s1", SendAt: in.SendAt}, nil
}

func (f *fakeScheduledStore) ClaimDueScheduled(_ context.Context, limit int, _ time.Duration) ([]domain.ScheduledMessage, error) {
	f.claims++
	n := min(limit, len(f.due))
	batch := f.due[:n]
	f.due = f.due[n:]
	return batch, nil
}

func (f *fakeScheduledStore) CompleteScheduled(_ context.Context, id, _ string) error {
	f.completed = append(f.completed, id)
	return nil
}

func (f *fakeScheduledStore) FailScheduled(_ context.Context, id, _, reason string) error {
	if f.failed == nil {
		f.failed = map[string]string{}
	}
	f.failed[id] = reason
	return nil
}

type fakeScheduledSender struct {
	targetErr error
	sendErr   error
	channel   []CreateChannelMessageInput
	dm        []CreateDMMessageInput
}

func (f *fakeScheduledSender) CreateChannelMessage(_ context.Context, in CreateChannelMessageInput) (domain.Message, error) {
	f.channel = append(f.channel, in)
	return domain.Message{ID: "m-" + in.IdempotencyKey}, f.sendErr
}

func (f *fakeScheduledSender) CreateDMMessage(_ context.Context, in CreateDMMessageInput) (domain.Message, error) {
	f.dm = append(f.dm, in)
	return domain.Message{ID: "m-" + in.IdempotencyKey}, f.sendErr
}

func (f *fakeScheduledSender) CheckScheduled(context.Context, ScheduleMessageInput) error {
	return f.targetErr
}

func (f *fakeScheduledSender) AttachmentLimits() (int, int64) { return 10, 1 << 20 }

var scheduledNow = time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

func newTestScheduled(store *fakeScheduledStore, sender *fakeScheduledSender, allow SendAllower) *ScheduledMessageService {
	s := NewScheduledMessageService(store, sender, allow, nil)
	s.now = func() time.Time { return scheduledNow }
	return s
}

func validSchedule(sendAt time.Time) ScheduleMessageInput {
	return ScheduleMessageInput{
		WorkspaceID: "w", SenderID: "u", TargetType: domain.ScheduledTargetChannel, TargetID: "c",
		BodyText: "  bom dia  ", BodyFormat: "v3", SendAt: sendAt,
	}
}

func TestScheduleValidatesTimeAndTarget(t *testing.T) {
	cases := []struct {
		name   string
		in     ScheduleMessageInput
		target error
		want   error
	}{
		{"past", validSchedule(scheduledNow.Add(-2 * time.Minute)), nil, domain.ErrInvalidInput},
		{"too far", validSchedule(scheduledNow.Add(MaxScheduleAhead + time.Minute)), nil, domain.ErrInvalidInput},
		{"empty body", func() ScheduleMessageInput {
			in := validSchedule(scheduledNow.Add(time.Hour))
			in.BodyText = " "
			return in
		}(), nil, domain.ErrInvalidInput},
		{"bad target type", func() ScheduleMessageInput {
			in := validSchedule(scheduledNow.Add(time.Hour))
			in.TargetType = "x"
			return in
		}(), nil, domain.ErrInvalidInput},
		{"no access", validSchedule(scheduledNow.Add(time.Hour)), domain.ErrNotFound, domain.ErrNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := &fakeScheduledStore{}
			_, err := newTestScheduled(store, &fakeScheduledSender{targetErr: tc.target}, nil).Schedule(t.Context(), tc.in)
			if !errors.Is(err, tc.want) || len(store.created) != 0 {
				t.Fatalf("err %v created %d, want %v and nothing stored", err, len(store.created), tc.want)
			}
		})
	}
}

func TestScheduleStoresTheNormalizedMessage(t *testing.T) {
	store := &fakeScheduledStore{}
	at := scheduledNow.Add(-30 * time.Second) // clock skew: accepted, sent at once
	if _, err := newTestScheduled(store, &fakeScheduledSender{}, nil).Schedule(t.Context(), validSchedule(at)); err != nil {
		t.Fatal(err)
	}
	got := store.created[0]
	if got.BodyText != "bom dia" || got.Priority != domain.MessagePriorityStandard ||
		got.MaxPending != MaxPendingScheduledMessages || !got.SendAt.Equal(at) {
		t.Fatalf("stored %+v", got)
	}
}

func TestDispatchSendsThroughTheOrdinaryPathOnce(t *testing.T) {
	store := &fakeScheduledStore{due: []domain.ScheduledMessage{
		{ID: "a", SenderID: "u", WorkspaceID: "w", TargetType: domain.ScheduledTargetChannel, TargetID: "c", BodyText: "oi", Attempts: 1},
		{ID: "b", SenderID: "u", WorkspaceID: "w", TargetType: domain.ScheduledTargetDM, TargetID: "d", BodyText: "oi", Attempts: 1},
	}}
	sender := &fakeScheduledSender{}
	spent := 0
	allow := func(context.Context, string, string) (bool, error) { spent++; return true, nil }
	newTestScheduled(store, sender, allow).DispatchDue(t.Context())

	if len(sender.channel) != 1 || sender.channel[0].IdempotencyKey != "scheduled:a" || sender.channel[0].ChannelID != "c" {
		t.Fatalf("channel sends %+v", sender.channel)
	}
	if len(sender.dm) != 1 || sender.dm[0].IdempotencyKey != "scheduled:b" || sender.dm[0].ConversationID != "d" {
		t.Fatalf("dm sends %+v", sender.dm)
	}
	if spent != 2 || len(store.completed) != 2 || len(store.failed) != 0 {
		t.Fatalf("budget %d completed %v failed %v", spent, store.completed, store.failed)
	}
}

func TestDispatchFailsWhatCanNeverBeSentAndKeepsTheRest(t *testing.T) {
	row := domain.ScheduledMessage{ID: "a", SenderID: "u", WorkspaceID: "w", TargetType: domain.ScheduledTargetChannel, TargetID: "c", BodyText: "oi", Attempts: 1}
	cases := []struct {
		name     string
		err      error
		attempts int
		want     string
	}{
		{"left the channel", domain.ErrNotFound, 1, domain.ScheduledFailureNoAccess},
		{"blocked link", domain.ErrMaliciousURL, 1, domain.ScheduledFailureBlockedLink},
		{"mention not eligible", domain.ErrMentionNotEligible, 1, domain.ScheduledFailureInvalid},
		{"link check down", domain.ErrURLCheckUnavailable, 1, ""},
		{"link check down for too long", domain.ErrURLCheckUnavailable, scheduledMaxAttempts, domain.ScheduledFailureUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := row
			r.Attempts = tc.attempts
			store := &fakeScheduledStore{due: []domain.ScheduledMessage{r}}
			newTestScheduled(store, &fakeScheduledSender{sendErr: tc.err}, nil).DispatchDue(t.Context())
			if store.failed["a"] != tc.want || len(store.completed) != 0 {
				t.Fatalf("failed %v completed %v, want reason %q", store.failed, store.completed, tc.want)
			}
		})
	}
}

func TestDispatchWaitsForTheSendBudget(t *testing.T) {
	store := &fakeScheduledStore{due: []domain.ScheduledMessage{{ID: "a", TargetType: domain.ScheduledTargetChannel, Attempts: 1}}}
	sender := &fakeScheduledSender{}
	deny := func(context.Context, string, string) (bool, error) { return false, nil }
	newTestScheduled(store, sender, deny).DispatchDue(t.Context())
	if len(sender.channel) != 0 || len(store.completed) != 0 || len(store.failed) != 0 {
		t.Fatal("a throttled row was sent or settled; it must wait for its lease")
	}
}

func TestDispatchNeverSendsForASuspendedAuthor(t *testing.T) {
	store := &fakeScheduledStore{inactive: true, due: []domain.ScheduledMessage{{ID: "a", TargetType: domain.ScheduledTargetChannel, Attempts: 1}}}
	sender := &fakeScheduledSender{}
	newTestScheduled(store, sender, nil).DispatchDue(t.Context())
	if len(sender.channel) != 0 || store.failed["a"] != domain.ScheduledFailureNoAccess {
		t.Fatalf("sent %d, failed %v; want nothing sent and no_access", len(sender.channel), store.failed)
	}
}

func TestDispatchSkipsARowWhoseClaimIsGone(t *testing.T) {
	store := &fakeScheduledStore{lost: true, due: []domain.ScheduledMessage{{ID: "a", TargetType: domain.ScheduledTargetChannel, Attempts: 1}}}
	sender := &fakeScheduledSender{}
	newTestScheduled(store, sender, nil).DispatchDue(t.Context())
	if len(sender.channel) != 0 || len(store.completed) != 0 || len(store.failed) != 0 {
		t.Fatal("a row whose claim ended was sent or settled")
	}
}

func TestDispatchDrainsABurstInOneTick(t *testing.T) {
	store := &fakeScheduledStore{}
	for i := range scheduledBatchSize*2 + 3 {
		store.due = append(store.due, domain.ScheduledMessage{ID: string(rune('a' + i%26)), TargetType: domain.ScheduledTargetChannel, Attempts: 1})
	}
	sender := &fakeScheduledSender{}
	newTestScheduled(store, sender, nil).DispatchDue(t.Context())
	if len(sender.channel) != scheduledBatchSize*2+3 || store.claims != 3 {
		t.Fatalf("sent %d in %d claims, want all %d in 3", len(sender.channel), store.claims, scheduledBatchSize*2+3)
	}
}

func (f *fakeScheduledStore) GetScheduled(context.Context, string, string) (domain.ScheduledMessage, error) {
	return f.current, f.getErr
}

func (f *fakeScheduledStore) UpdateScheduled(_ context.Context, in storage.UpdateScheduledInput) (domain.ScheduledMessage, error) {
	f.updated = append(f.updated, in)
	return domain.ScheduledMessage{ID: in.ID}, nil
}

const (
	extraFileA = "a1000000-0000-4000-8000-00000000000a"
	extraFileB = "a1000000-0000-4000-8000-00000000000b"
)

// Issue #1395: a message may be only its files, and the reminders follow the
// send's own rule.
func TestScheduleAppliesTheSendRulesToTheExtras(t *testing.T) {
	in := validSchedule(scheduledNow.Add(time.Hour))
	in.BodyText, in.ParentMessageID = "", " p "
	in.AttachmentIDs = []string{extraFileA}
	store := &fakeScheduledStore{}
	if _, err := newTestScheduled(store, &fakeScheduledSender{}, nil).Schedule(t.Context(), in); err != nil {
		t.Fatal(err)
	}
	got := store.created[0]
	if want := (domain.ScheduledExtras{ParentMessageID: "p", AttachmentIDs: []string{extraFileA}}); !reflect.DeepEqual(got.ScheduledExtras, want) {
		t.Fatalf("stored %+v", got)
	}
	if got.MaxAttachmentBytes != 1<<20 || !got.KeepAttachmentsUntil.Equal(in.SendAt.Add(scheduledAttachmentGrace)) {
		t.Fatalf("files bounded by %d, kept until %s", got.MaxAttachmentBytes, got.KeepAttachmentsUntil)
	}
	for name, change := range map[string]func(*ScheduleMessageInput){
		"reminders without urgency": func(in *ScheduleMessageInput) { in.PersistentNotifications = true },
		"not a file id":             func(in *ScheduleMessageInput) { in.AttachmentIDs = []string{"x"} },
		"the same file twice":       func(in *ScheduleMessageInput) { in.AttachmentIDs = []string{extraFileA, extraFileA} },
	} {
		bad := in
		change(&bad)
		if _, err := newTestScheduled(store, &fakeScheduledSender{}, nil).Schedule(t.Context(), bad); !errors.Is(err, domain.ErrInvalidInput) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestUpdateTakesOffOnlyWhatItNames(t *testing.T) {
	store := &fakeScheduledStore{current: domain.ScheduledMessage{WorkspaceID: "w", TargetID: "c", ScheduledExtras: domain.ScheduledExtras{
		ParentMessageID: "p", AttachmentIDs: []string{extraFileA, extraFileB},
		AcknowledgementRequired: true, PersistentNotifications: true}}}
	svc := newTestScheduled(store, &fakeScheduledSender{}, nil)
	edit := UpdateScheduledMessageInput{ID: "s", SenderID: "u", Priority: domain.MessagePriorityUrgent, BodyFormat: "v3",
		SendAt: scheduledNow.Add(time.Hour)}
	for _, tc := range []struct {
		name      string
		priority  domain.MessagePriority
		reference bool
		files     []string
		want      domain.ScheduledExtras
		err       error
	}{
		{"one file", domain.MessagePriorityUrgent, false, []string{extraFileA}, domain.ScheduledExtras{
			ParentMessageID: "p", AttachmentIDs: []string{extraFileB}, AcknowledgementRequired: true, PersistentNotifications: true}, nil},
		{"the reply and the urgency", domain.MessagePriorityStandard, true, nil,
			domain.ScheduledExtras{AttachmentIDs: []string{extraFileA, extraFileB}}, nil},
		{"everything there was", domain.MessagePriorityUrgent, true, []string{extraFileA, extraFileB}, domain.ScheduledExtras{}, domain.ErrInvalidInput},
	} {
		in := edit
		in.Priority, in.RemoveReference, in.RemoveAttachmentIDs = tc.priority, tc.reference, tc.files
		store.updated = []storage.UpdateScheduledInput{{}}
		if _, err := svc.Update(t.Context(), in); !errors.Is(err, tc.err) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.err)
		}
		if got := store.updated[len(store.updated)-1].ScheduledExtras; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: left %+v", tc.name, got)
		}
	}
	store.getErr = domain.ErrNotFound
	if _, err := svc.Update(t.Context(), edit); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("someone else's: %v", err)
	}
}

var dispatchedExtras = domain.ScheduledExtras{ReferencedMessageID: "r", AttachmentIDs: []string{extraFileA}, AcknowledgementRequired: true}

func TestDispatchCarriesTheExtras(t *testing.T) {
	extras := dispatchedExtras
	for _, targetType := range []string{domain.ScheduledTargetChannel, domain.ScheduledTargetDM} {
		sender := &fakeScheduledSender{}
		newTestScheduled(&fakeScheduledStore{due: []domain.ScheduledMessage{{ID: "a", TargetType: targetType, Attempts: 1, ScheduledExtras: extras}}},
			sender, nil).DispatchDue(t.Context())
		var got domain.ScheduledExtras
		for _, in := range sender.channel {
			got = domain.ScheduledExtras{ReferencedMessageID: in.ReferencedMessageID, AttachmentIDs: in.AttachmentIDs, AcknowledgementRequired: in.AcknowledgementRequired}
		}
		for _, in := range sender.dm {
			got = domain.ScheduledExtras{ReferencedMessageID: in.ReferencedMessageID, AttachmentIDs: in.AttachmentIDs, AcknowledgementRequired: in.AcknowledgementRequired}
		}
		if !reflect.DeepEqual(got, extras) {
			t.Errorf("%s sent %+v", targetType, got)
		}
	}
}

func TestDispatchNamesWhichExtraFailed(t *testing.T) {
	extras := dispatchedExtras
	for name, tc := range map[string]struct {
		extras   domain.ScheduledExtras
		checkErr error
		want     string
	}{
		"a file":                          {extras, nil, domain.ScheduledFailureAttachment},
		"the message it quotes":           {extras, domain.ErrInvalidMessageReference, domain.ScheduledFailureReference},
		"the conversation":                {extras, domain.ErrNotFound, domain.ScheduledFailureNoAccess},
		"unknown for now":                 {extras, errors.New("database"), ""},
		"the conversation, without files": {domain.ScheduledExtras{AcknowledgementRequired: true}, nil, domain.ScheduledFailureNoAccess},
	} {
		store := &fakeScheduledStore{due: []domain.ScheduledMessage{{ID: "a", TargetType: domain.ScheduledTargetChannel, Attempts: 1, ScheduledExtras: tc.extras}}}
		newTestScheduled(store, &fakeScheduledSender{sendErr: domain.ErrNotFound, targetErr: tc.checkErr}, nil).DispatchDue(t.Context())
		if store.failed["a"] != tc.want {
			t.Errorf("%s: failed as %q, want %q", name, store.failed["a"], tc.want)
		}
	}
}
