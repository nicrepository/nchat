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
		{"SUM(A1,)", true},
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

func TestOrdinaryExcelFormulaFamilies(t *testing.T) {
	for _, value := range []string{
		`SUMIFS('Assignee Register'!$H:$H,'Assignee Register'!$B:$B,A1)`,
		`IF(OR(A1="",WEEKDAY(A1,2)>5),,15%)`,
		`COUNT(2:70)+COUNT(A:A)`,
		`WORKDAY(DATE(2026,12,1),10)+DAY(TODAY())`,
		`ROUND(AVERAGE(A1:A10)*1.5%,2)`,
		`IFNA(INDEX(C1:C10,MATCH(B1,B1:B10,0)),#N/A)`,
		`_xlfn.XLOOKUP(B1,B1:B10,C1:C10,"")`,
		`_xlfn._xlws.FILTER(A1:A10,B1:B10="Yes","")`,
		`TEXTJOIN(", ",TRUE,TRIM(A1),UPPER(B1))`,
		`MEDIAN(A1:A10)+STDEV.S(B1:B10)`,
		`PMT(5%/12,60,10000)`,
	} {
		if !passiveXLSXFormula(value) {
			t.Errorf("local Excel formula rejected: %s", value)
		}
	}
	for _, value := range []string{
		`_xlfn.OTHER(A1)`, `_xlfn._xlws.OTHER(A1)`, `INDIRECT(A1)`, `HYPERLINK(A1)`,
		`VLOOKUP(A1,[Other]Sheet!A:B,2,FALSE)`, `SUM(,OTHER(A1),)`, `(,)`,
	} {
		if passiveXLSXFormula(value) {
			t.Errorf("formula outside local policy accepted: %s", value)
		}
	}
}

func TestSpreadsheetXMLChecksFormulaTypeAndBudget(t *testing.T) {
	for _, test := range []struct {
		part string
		want error
	}{
		{"<f t=\"normal\">SUM(A1)</f>", nil},
		{"<f ca=\"1\" aca=\"false\">WEEKDAY(A1,2)</f>", nil},
		{"<f ca=\"invalid\">SUM(A1)</f>", errActive},
		{"<f bx=\"1\">SUM(A1)</f>", errActive},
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
