package filepolicy

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

// The rules live in documentguard; these are the decisions an upload gets from
// them (issue #1209).
func TestRTFDecisions(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		decision   Decision
		code       Code
	}{
		{"passive", `{\rtf1\ansi Previs\'e3o de custos\par}`, Allow, Recognized},
		{"plain text renamed", "Previsão de custos", Reject, Invalid},
		{"page renamed", "<html><script>alert(1)</script></html>", Reject, Invalid},
		{"program renamed", "MZ\x90\x00", Reject, Active},
		{"cut", `{\rtf1 Previs`, Reject, Active},
		{"embedded object", `{\rtf1{\object\objemb{\*\objdata 0105}}}`, Reject, Active},
		{"command", `{\rtf1{\field{\*\fldinst DDEAUTO cmd}{\fldrslt x}}}`, Reject, Active},
		{"empty", "", Reject, Invalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := inspectFixture(t, "nota.rtf", "application/rtf", []byte(tc.body), allProfiles)
			if r.Decision != tc.decision || r.Code != tc.code {
				t.Fatalf("got %s/%s (%s), want %s/%s", r.Decision, r.Code, r.Detail, tc.decision, tc.code)
			}
		})
	}
}

func TestRTFDetailNeverCarriesDocumentContent(t *testing.T) {
	r := inspectFixture(t, "nota.rtf", "", []byte(`{\rtf1 senha{\field{\*\fldinst DDE segredo}{\fldrslt x}}}`), allProfiles)
	if r.Detail == "" || strings.Contains(r.Detail, "senha") || strings.Contains(r.Detail, "segredo") {
		t.Fatalf("detail = %q", r.Detail)
	}
}

func TestRTFFollowsTheOfficeSizeCeiling(t *testing.T) {
	const head = `{\rtf1`
	source := bytes.NewReader([]byte(head + strings.Repeat(" ", 512)))
	r, err := Inspect(context.Background(), source, MaxOfficeContainerBytes+1, "nota.rtf", "", allProfiles)
	if err != nil || r.Decision != Indeterminate || r.Code != BudgetExceeded {
		t.Fatalf("got %s/%s, %v", r.Decision, r.Code, err)
	}
	// Larger than any text file and still inspected to the end.
	large := head + strings.Repeat("\n0123456789abcdef", int(MaxTextBytes)/16) + "}"
	if r := inspectFixture(t, "nota.rtf", "", []byte(large), allProfiles); r.Decision != Allow {
		t.Fatalf("got %s/%s", r.Decision, r.Code)
	}
}

func TestRTFReadFailureIsNotAVerdict(t *testing.T) {
	broken := errors.New("storage failed")
	head := []byte(`{\rtf1 texto`)
	if err := inspectRTF(context.Background(), io.MultiReader(bytes.NewReader(head), iotest.ErrReader(broken)), 64, head); !errors.Is(err, broken) || errors.Is(err, errActive) {
		t.Fatalf("inspectRTF = %v", err)
	}
}
