package filepolicy

import (
	"context"
	_ "embed"
	"encoding/xml"
	"fmt"
	"regexp"
	"strings"
)

const (
	maxFormulaBytes = 8192
	maxFormulaDepth = 32
	a1Column        = "\\$?[A-Z]{1,3}"
	a1Row           = "\\$?[1-9][0-9]{0,6}"
	a1Cell          = a1Column + a1Row
	// externalBook is the index form Excel stores for a sheet of another workbook
	// ([1]Plan1!A1, '[1]Plan 1'!A1): the number names an externalReference of this
	// workbook, whose path the External externalLinkPath relationship carries and
	// externalLinkTarget judges. A path written inside a formula is never admitted.
	externalBook = "\\[[1-9][0-9]{0,3}\\]"
	localSheet   = "(?:'(?:" + externalBook + ")?(?:[\\p{L}\\p{N}_. -]|''){1,31}'|(?:" + externalBook + ")?[\\p{L}_][\\p{L}\\p{N}_.]{0,30})!"
	localArea    = "(?:" + localSheet + ")?(?:" + a1Cell + "(?::" + a1Cell + ")?|" +
		a1Column + ":" + a1Column + "|" + a1Row + ":" + a1Row + ")"
)

var (
	formulaCall     = regexp.MustCompile("(?i)^((?:_xlfn\\.(?:_xlws\\.)?)?[A-Z][A-Z0-9]*(?:\\.[A-Z0-9]+)*)[ \t]*\\(")
	formulaOperator = regexp.MustCompile("^(?:<=|>=|<>|[=<>&+*/^-])")
	formulaAtom     = regexp.MustCompile("(?i)^(?:\"(?:[^\"\\r\\n]|\"\")*\"|" +
		localArea + "|#(?:DIV/0!|N/A|NAME\\?|NULL!|NUM!|REF!|VALUE!|SPILL!|CALC!)|" +
		"(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:E[+-]?[0-9]+)?|TRUE|FALSE)")
	printAreas = regexp.MustCompile("(?i)^" + localArea + "(?:[ \t]*,[ \t]*" + localArea + ")*$")
)

//go:embed xlsx_local_functions.txt
var localFormulaCatalog string

var localFormulaNames = func() map[string]struct{} {
	names := make(map[string]struct{})
	for line := range strings.SplitSeq(localFormulaCatalog, "\n") {
		list, _, _ := strings.Cut(line, "#")
		for _, name := range strings.Fields(list) {
			names[name] = struct{}{}
		}
	}
	return names
}()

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
		rest = strings.TrimLeft(rest, " \t%")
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
		rest, ok := formulaArgument(input, depth)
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

func formulaArgument(input string, depth int) (string, bool) {
	input = formulaSpace(input)
	// Excel preserves omitted arguments as empty slots between separators.
	if input != "" && (input[0] == ',' || input[0] == ')') {
		return input, true
	}
	return formulaExpression(input, depth)
}

func formulaSpace(input string) string { return strings.TrimLeft(input, " \t") }

func localFormulaFunction(name string) bool {
	for _, ch := range name {
		if ch > 127 {
			return false
		}
	}
	canonical := strings.ToUpper(name)
	if bare, ok := strings.CutPrefix(canonical, "_XLFN."); ok {
		canonical = strings.TrimPrefix(bare, "_XLWS.")
	}
	_, allowed := localFormulaNames[canonical]
	return allowed
}

type spreadsheetFormula struct {
	reading    bool
	printRange bool
	// A cell that reuses a shared formula (t="shared" with si, no ref) has no
	// text of its own; the master cell's text is validated where it appears.
	sharedDependent bool
	text            strings.Builder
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
		return fmt.Errorf("%w: element inside formula", errActive)
	}
	switch strings.ToLower(e.Name.Local) {
	case "f":
		kind, ok := formulaKind(e.Attr)
		if !ok {
			return fmt.Errorf("%w: formula attributes", errActive)
		}
		f.sharedDependent = kind == "shared" && attr(e, "ref") == ""
	case "definedname":
		if !passiveDefinedName(e) {
			return fmt.Errorf("%w: defined name", errActive)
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

// formulaKind admits normal, shared and array cell formulas, the ones Excel
// writes when a formula is filled across cells or entered as an array. Their
// text is validated like any other formula. Data tables (t="dataTable") and
// every other attribute stay refused.
func formulaKind(fields []xml.Attr) (string, bool) {
	kind, ref, si := "normal", false, false
	for _, field := range fields {
		switch field.Name {
		case xml.Name{Local: "t"}:
			if field.Value != "normal" && field.Value != "shared" && field.Value != "array" {
				return "", false
			}
			kind = field.Value
		case xml.Name{Local: "ca"}, xml.Name{Local: "aca"}:
			if field.Value != "true" && field.Value != "false" && field.Value != "1" && field.Value != "0" {
				return "", false
			}
		case xml.Name{Local: "ref"}:
			if !cellRange.MatchString(field.Value) {
				return "", false
			}
			ref = true
		case xml.Name{Local: "si"}:
			if !sharedIndex.MatchString(field.Value) {
				return "", false
			}
			si = true
		default:
			return "", false
		}
	}
	switch kind {
	case "shared":
		return kind, si
	case "array":
		return kind, ref && !si
	}
	return kind, !ref && !si
}

var (
	cellRange   = regexp.MustCompile(`^[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?$`)
	sharedIndex = regexp.MustCompile(`^[0-9]{1,6}$`)
)

func (f *spreadsheetFormula) finish() error {
	if !f.valid() {
		return fmt.Errorf("%w: formula %s", errActive, f.refusal())
	}
	f.text.Reset()
	f.reading = false
	f.printRange = false
	f.sharedDependent = false
	return nil
}

func (f *spreadsheetFormula) valid() bool {
	if f.sharedDependent && strings.TrimSpace(f.text.String()) == "" {
		return true
	}
	if f.printRange {
		return printAreas.MatchString(strings.Trim(f.text.String(), " \t"))
	}
	return passiveXLSXFormula(f.text.String())
}

// refusal names, for logs, the first function outside the local set or else
// the formula syntax; never the formula text itself.
func (f *spreadsheetFormula) refusal() string {
	if f.printRange {
		return "print area"
	}
	text := f.text.String()
	for i := 0; i < len(text); i++ {
		if i > 0 && strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._", rune(text[i-1])) {
			continue
		}
		if call := formulaCall.FindStringSubmatchIndex(text[i:]); call != nil {
			if name := text[i+call[2] : i+call[3]]; !localFormulaFunction(name) {
				return "function " + logToken(name)
			}
		}
	}
	return "syntax"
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
