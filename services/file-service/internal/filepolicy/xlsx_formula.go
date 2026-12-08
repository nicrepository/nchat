package filepolicy

import (
	"context"
	"encoding/xml"
	"regexp"
	"strings"
)

const (
	maxFormulaBytes = 8192
	maxFormulaDepth = 32
	a1Column        = "\\$?[A-Z]{1,3}"
	a1Row           = "\\$?[1-9][0-9]{0,6}"
	a1Cell          = a1Column + a1Row
	localSheet      = "(?:'(?:[\\p{L}\\p{N}_. -]|''){1,31}'|[\\p{L}_][\\p{L}\\p{N}_.]{0,30})!"
	printArea       = "(?:" + localSheet + ")?(?:" + a1Cell + "(?::" + a1Cell + ")?|" +
		a1Column + ":" + a1Column + "|" + a1Row + ":" + a1Row + ")"
)

var (
	formulaCall     = regexp.MustCompile("(?i)^([A-Z][A-Z0-9]*)[ \t]*\\(")
	formulaOperator = regexp.MustCompile("^(?:<=|>=|<>|[=<>&+*/^-])")
	formulaAtom     = regexp.MustCompile("(?i)^(?:\"(?:[^\"\\r\\n]|\"\")*\"|" +
		"(?:" + localSheet + ")?" + a1Cell + "(?::" + a1Cell + ")?|" +
		"(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:E[+-]?[0-9]+)?|TRUE|FALSE)")
	printAreas = regexp.MustCompile("(?i)^" + printArea + "(?:[ \t]*,[ \t]*" + printArea + ")*$")
)

func passiveXLSXFormula(value string) bool {
	rest, ok := formulaExpression(value, 0)
	return ok && rest == ""
}

func formulaExpression(input string, depth int) (string, bool) {
	for {
		rest, ok := formulaOperand(input, depth)
		if !ok {
			return "", false
		}
		op := formulaOperator.FindStringIndex(rest)
		if op == nil {
			return rest, true
		}
		input = rest[op[1]:]
	}
}

func formulaOperand(input string, depth int) (string, bool) {
	if depth > maxFormulaDepth {
		return "", false
	}
	input = strings.TrimLeft(input, " \t+-")
	if call := formulaCall.FindStringSubmatchIndex(input); call != nil {
		if !localFormulaFunction(input[call[2]:call[3]]) {
			return "", false
		}
		return formulaArguments(input[call[1]:], depth+1)
	}
	if strings.HasPrefix(input, "(") {
		rest, ok := formulaExpression(input[1:], depth+1)
		if !ok || !strings.HasPrefix(rest, ")") {
			return "", false
		}
		return formulaSpace(rest[1:]), true
	}
	if atom := formulaAtom.FindStringIndex(input); atom != nil {
		return formulaSpace(input[atom[1]:]), true
	}
	return "", false
}

func formulaArguments(input string, depth int) (string, bool) {
	for {
		rest, ok := formulaExpression(input, depth)
		if !ok || rest == "" {
			return "", false
		}
		switch rest[0] {
		case ')':
			return formulaSpace(rest[1:]), true
		case ',':
			input = rest[1:]
		default:
			return "", false
		}
	}
}

func formulaSpace(input string) string { return strings.TrimLeft(input, " \t") }

func localFormulaFunction(name string) bool {
	switch strings.ToUpper(name) {
	case "SUM", "SUMIF", "SUMIFS", "COUNT", "COUNTA", "COUNTIF", "COUNTIFS",
		"AVERAGE", "AVERAGEIF", "MIN", "MAX", "ROUND", "ROUNDUP", "ROUNDDOWN",
		"ABS", "MOD", "IF", "IFERROR", "AND", "OR", "NOT", "TEXT":
		return true
	}
	return false
}

type spreadsheetFormula struct {
	reading    bool
	printRange bool
	text       strings.Builder
}

func validateSpreadsheetXML(ctx context.Context, b []byte, visit xmlVisit) error {
	var formula spreadsheetFormula
	return validateXMLTokens(ctx, b, visit, formula.observe)
}

func (f *spreadsheetFormula) observe(token xml.Token) error {
	switch t := token.(type) {
	case xml.StartElement:
		return f.start(t)
	case xml.CharData:
		if f.reading {
			if f.text.Len()+len(t) > maxFormulaBytes {
				return errBudget
			}
			_, _ = f.text.Write(t)
		}
	case xml.EndElement:
		if f.reading {
			return f.finish()
		}
	}
	return nil
}

func (f *spreadsheetFormula) start(e xml.StartElement) error {
	if f.reading {
		return errActive
	}
	switch strings.ToLower(e.Name.Local) {
	case "f":
		for _, field := range e.Attr {
			if field.Name != (xml.Name{Local: "t"}) || field.Value != "normal" {
				return errActive
			}
		}
	case "definedname":
		if !passiveDefinedName(e) {
			return errActive
		}
		switch strings.ToLower(attr(e, "name")) {
		case "_xlnm.print_area", "_xlnm.print_titles":
			f.printRange = true
		}
	case "formula", "formula1", "formula2", "calculatedcolumnformula", "totalsrowformula":
	default:
		return nil
	}
	f.reading = true
	return nil
}

func (f *spreadsheetFormula) finish() error {
	if !f.valid() {
		return errActive
	}
	f.text.Reset()
	f.reading = false
	f.printRange = false
	return nil
}

func (f *spreadsheetFormula) valid() bool {
	if f.printRange {
		return printAreas.MatchString(strings.Trim(f.text.String(), " \t"))
	}
	return passiveXLSXFormula(f.text.String())
}

func passiveDefinedName(e xml.StartElement) bool {
	name := strings.ToUpper(attr(e, "name"))
	if name == "" || localFormulaFunction(name) || strings.HasPrefix(strings.TrimPrefix(name, "_XLNM."), "AUTO_") {
		return false
	}
	for _, field := range e.Attr {
		switch strings.ToLower(field.Name.Local) {
		case "function", "vbprocedure", "xlm", "functiongroupid", "shortcutkey":
			return false
		}
	}
	return true
}
