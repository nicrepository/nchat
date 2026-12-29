package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

type fakeSequences struct {
	seq *int64
	err error
}

func (f fakeSequences) MessageSequence(context.Context, string, string) (*int64, error) {
	return f.seq, f.err
}

// While timelines are in message_seq order (issue #1221), a message served on
// its own says where it goes; otherwise none does.
func TestMessageService_ServesTheSequenceOnlyWhileTimelinesAreOrderedByIt(t *testing.T) {
	seq := int64(7)
	message := domain.Message{ID: "m-1", WorkspaceID: "ws-1", ChannelID: "ch-1", SenderID: user1,
		Kind: domain.MessageKindUser, Status: domain.MessageStatusActive, BodyFormat: domain.MessageBodyFormatV1}
	for name, tc := range map[string]struct {
		reader  service.MessageSequenceReader
		want    *int64
		readErr bool
	}{
		"off":    {nil, nil, false},
		"on":     {fakeSequences{seq: &seq}, &seq, false},
		"failed": {fakeSequences{err: errors.New("down")}, nil, true},
	} {
		t.Run(name, func(t *testing.T) {
			store := &fakeMessageStore{createdMessage: message,
				messagesByKey: map[string]domain.Message{"ws-1:m-1": message}}
			publisher := &fakePublisher{}
			svc := service.NewMessageService(&fakeChannelStore{visibleChannel: publicActiveChannel("ws-1", "ch-1")}, &fakeDMStore{}, store)
			if tc.reader != nil {
				svc.WithMessageSequences(tc.reader)
			}
			svc.SetPublisher(publisher)

			// A message that was committed is served and published whatever happens
			// to its position.
			created, err := svc.CreateChannelMessage(t.Context(), service.CreateChannelMessageInput{
				WorkspaceID: "ws-1", ChannelID: "ch-1", SenderID: user1, BodyText: "hello"})
			if err != nil || created.Seq != tc.want {
				t.Fatalf("created seq = %v, %v", created.Seq, err)
			}
			if got := waitForPublishCalls(t, publisher, 1)[0].msg.Seq; got != tc.want {
				t.Fatalf("published seq = %v", got)
			}
			got, err := svc.GetChannelMessage(t.Context(), service.GetChannelMessageInput{
				WorkspaceID: "ws-1", ChannelID: "ch-1", CallerID: user1, MessageID: "m-1"})
			if (err != nil) != tc.readErr || err == nil && got.Seq != tc.want {
				t.Fatalf("read seq = %v, %v", got.Seq, err)
			}
		})
	}
}
