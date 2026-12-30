package readreceiptpolicy

import "testing"

func TestPolicyMatrix(t *testing.T) {
	conversations := []string{ConversationDirect, ConversationGroup, ConversationChannel, "", "unknown"}
	for mode, want := range map[Mode][5]bool{
		Disabled:                {},
		Direct:                  {true},
		DirectAndGroups:         {true, true},
		DirectGroupsAndChannels: {true, true, true},
		"":                      {},
		"everything":            {},
	} {
		for i, conversation := range conversations {
			if got := mode.Allows(conversation); got != want[i] {
				t.Errorf("%q allows %q = %v, want %v", mode, conversation, got, want[i])
			}
			// Names need the mode as well, and never apply to a direct conversation.
			names := want[i] && conversation != ConversationDirect
			if got := (Policy{mode, true}).AllowsReaderNames(conversation); got != names {
				t.Errorf("%q with names lists readers in %q = %v, want %v", mode, conversation, got, names)
			}
			if (Policy{mode, false}).AllowsReaderNames(conversation) {
				t.Errorf("%q without names lists readers in %q", mode, conversation)
			}
		}
	}
}

func TestModeValid(t *testing.T) {
	for _, mode := range Modes {
		if !mode.Valid() {
			t.Errorf("%q is not valid", mode)
		}
	}
	for _, mode := range []Mode{"", "DISABLED", " direct", "channels"} {
		if mode.Valid() {
			t.Errorf("%q is valid", mode)
		}
	}
	if Default != Disabled {
		t.Errorf("the default is %q", Default)
	}
}
