package filepolicy

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestPassiveXLSXFormula(t *testing.T) {
	for _, test := range []struct {
		value string
		want  bool
	}{
		{"sum('Horas por projeto'!$A$1:$A$2)", true},
		{"SUMIF(Sheet1!A1:A20,\"Complete\",Sheet1!B1:B20)", true},
		{"COUNTIF(A1:A4,\"A\"\"B\")", true},
		{"IF((A1+B1)>=2,ROUND(-.5E+1,1),0)", true},
		{"TRUE", true},
		{"\"Yes,No\"", true},
		{"", false},
		{"OTHER(A1)", false},
		{"SUM([Other]Sheet!A1)", false},
		{"SUM(A1;B2)", false},
		{"SUM(A1,)", false},
		{"SUM(A1", false},
		{"(A1", false},
		{"(A1,B2)", false},
		{"A1 +", false},
		{strings.Repeat("(", 33) + "1" + strings.Repeat(")", 33), false},
	} {
		if got := passiveXLSXFormula(test.value); got != test.want {
			t.Errorf("formula %q allowed=%t, want %t", test.value, got, test.want)
		}
	}
}

func TestSpreadsheetXMLChecksFormulaTypeAndBudget(t *testing.T) {
	for _, test := range []struct {
		part string
		want error
	}{
		{"<f t=\"normal\">SUM(A1)</f>", nil},
		{"<f t=\"shared\">SUM(A1)</f>", errActive},
		{"<f><v>1</v></f>", errActive},
		{"<definedName name=\"LocalArea\">Sheet1!A1</definedName>", nil},
		{"<definedName name=\"SUM\">Sheet1!A1</definedName>", errActive},
		{"<definedName name=\"LocalArea\" function=\"true\">Sheet1!A1</definedName>", errActive},
		{"<formula1>" + strings.Repeat("1", 8193) + "</formula1>", errBudget},
	} {
		body := []byte("<part>" + test.part + "</part>")
		if err := validateSpreadsheetXML(context.Background(), body, nil); !errors.Is(err, test.want) {
			t.Errorf("formula XML with length %d returned %v, want %v", len(body), err, test.want)
		}
	}
}

func TestXLSXRetainsLocalPrintTitles(t *testing.T) {
	book := rewriteFixture(t, officeFixture(t, "xlsx"), func(name, body string) string {
		if name == "xl/workbook.xml" {
			return strings.Replace(body, "</workbook>", "<definedNames><definedName name=\"_xlnm.Print_Titles\" localSheetId=\"0\">'Sheet 1'!$1:$2,'Sheet 1'!$A:$C</definedName></definedNames></workbook>", 1)
		}
		return body
	})
	if got := inspectFixture(t, "print-titles.xlsx", "", book, allProfiles); got.Decision != Allow {
		t.Fatalf("local print metadata returned %s/%s", got.Decision, got.Code)
	}
}
