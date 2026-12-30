// Package readreceiptpolicy is the vocabulary of a workspace's read receipt
// policy (issue #1226, decision A-8): in which types of conversation receipts
// exist, and whether groups and channels may list readers by name.
//
// admin-service writes it and chat-service obeys it, both on chat.workspaces,
// where a CHECK (chat/000087) holds the same modes.
package readreceiptpolicy

import "slices"

type Mode string

const (
	Disabled                Mode = "disabled"
	Direct                  Mode = "direct"
	DirectAndGroups         Mode = "direct_and_groups"
	DirectGroupsAndChannels Mode = "direct_groups_and_channels"
	Default                      = Disabled
	ConversationDirect           = "direct"
	ConversationGroup            = "group"
	ConversationChannel          = "channel"
)

// Modes lists every mode, each allowing what the one before it does and more.
var Modes = []Mode{Disabled, Direct, DirectAndGroups, DirectGroupsAndChannels}

// Policy is what a workspace stores.
type Policy struct {
	Mode Mode
	// ReaderNames is the independent switch for lists of readers. It says nothing
	// about direct conversations, where a receipt already names its only reader.
	ReaderNames bool
}

func (m Mode) Valid() bool { return slices.Contains(Modes, m) }

// Allows says whether receipts exist in a type of conversation. An unknown mode
// or type has none.
func (m Mode) Allows(conversation string) bool {
	first := slices.Index([]string{ConversationDirect, ConversationGroup, ConversationChannel}, conversation) + 1
	return first > 0 && slices.Index(Modes, m) >= first
}

// AllowsReaderNames says whether readers may be listed by name there: the switch
// never reaches past the mode.
func (p Policy) AllowsReaderNames(conversation string) bool {
	return p.ReaderNames && conversation != ConversationDirect && p.Mode.Allows(conversation)
}
