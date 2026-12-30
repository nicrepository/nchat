package documentguard

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/url"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxXMLBytes     = 8 << 20
	MaxDepth        = 64
	MaxAttributes   = 64
	XLinkNS         = "http://www.w3.org/1999/xlink"
	RelationshipsNS = "http://schemas.openxmlformats.org/package/2006/relationships"
	SpreadsheetNS   = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
	officeNS        = "urn:oasis:names:tc:opendocument:xmlns:office:1.0"
	odfTextNS       = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
	odfDrawingNS    = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
)

func RelationshipPart(name string) bool { return strings.HasSuffix(strings.ToLower(name), ".rels") }

// Inspect validates decoded XML names/attributes, never their serialized spelling.
// Input, depth and attributes are bounded; encoding/xml has no external resolver.
func Inspect(ctx context.Context, body []byte, part string, exists func(string) bool) error {
	return InspectAllowing(ctx, body, part, exists, nil)
}

// InspectAllowing is Inspect for a caller that has already admitted some
// relationships on its own, stricter terms (the file policy's workbook external
// links): allow is asked about each Relationship before the active and external
// rules, and a true answer skips both. Every other rule still applies. A nil
// allow is Inspect; converters and previews keep calling Inspect.
func InspectAllowing(ctx context.Context, body []byte, part string, exists func(string) bool, allow func(xml.StartElement) bool) error {
	if len(body) > MaxXMLBytes || !utf8.Valid(body) {
		return ErrUnsafe
	}
	state := xmlState{part: part, exists: exists, allowRelationship: allow}
	if err := state.decode(ctx, xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(body, []byte("\xef\xbb\xbf"))))); err != nil {
		return err
	}
	if state.depth != 0 || state.roots != 1 {
		return ErrUnsafe
	}
	return state.closeFields()
}

func (s *xmlState) decode(ctx context.Context, d *xml.Decoder) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		token, err := d.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return ErrUnsafe
		}
		if err = s.token(token); err != nil {
			return err
		}
	}
}

type xmlState struct {
	part              string
	exists            func(string) bool
	allowRelationship func(xml.StartElement) bool
	depth, roots      int
	scripts           bool
	// Word field instructions being collected, innermost last (fieldChars).
	fields      []*fieldInstruction
	instrText   bool
	looseFields fieldInstruction
}

func (s *xmlState) token(token xml.Token) error {
	switch t := token.(type) {

	case xml.StartElement:
		return s.start(t)
	case xml.EndElement:
		s.depth--
		if t.Name.Local == "scripts" {
			s.scripts = false
		}
		if strings.EqualFold(t.Name.Local, "instrText") {
			s.instrText = false
		}
	case xml.CharData:
		if (s.scripts || s.depth == 0) && strings.TrimSpace(string(t)) != "" {
			return ErrUnsafe
		}
		if s.instrText {
			return s.fieldText(t)
		}
	}
	return s.declaration(token)
}

func (s *xmlState) declaration(token xml.Token) error {
	switch t := token.(type) {
	case xml.Directive:
		return ErrUnsafe
	case xml.ProcInst:
		if t.Target != "xml" || s.depth != 0 || s.roots != 0 {
			return unsafe("processing instruction " + label(t.Target))
		}
	}
	return nil
}

func (s *xmlState) start(e xml.StartElement) error {
	if s.scripts {
		return ErrUnsafe
	}
	if s.depth == 0 {
		s.roots++
	}
	s.depth++
	if s.depth > MaxDepth || len(e.Attr) > MaxAttributes {
		return ErrUnsafe
	}
	if err := s.element(e); err != nil {
		return err
	}
	if err := s.attributes(e); err != nil {
		return err
	}
	if RelationshipPart(s.part) {
		return s.relationship(e)
	}
	return nil
}

var active = map[string]bool{"script": true, "object": true, "object-ole": true, "plugin": true, "oleobject": true, "activex": true, "applet": true, "event-listener": true, "event-listeners": true, "execute-macro": true, "encryption-data": true, "encrypted-package": true, "altchunk": true, "ddelink": true, "externallink": true, "foreignobject": true}

func (s *xmlState) element(e xml.StartElement) error {
	local := strings.ToLower(e.Name.Local)
	if active[local] || e.Name.Space == "http://www.w3.org/2001/XInclude" {
		return unsafe("element " + label(local))
	}
	if err := s.wordField(local, e); err != nil {
		return err
	}
	if e.Name.Local == "scripts" {
		if e.Name.Space != officeNS {
			return ErrUnsafe
		}
		s.scripts = true
	}

	return nil
}

func (s *xmlState) attributes(e xml.StartElement) error {
	seen := map[xml.Name]bool{}
	for _, a := range e.Attr {
		if seen[a.Name] {
			return ErrUnsafe
		}
		seen[a.Name] = true
		if err := s.attribute(e, a); err != nil {
			return err
		}
	}
	return nil
}

func (s *xmlState) attribute(e xml.StartElement, a xml.Attr) error {
	name := strings.ToLower(a.Name.Local)
	if strings.HasPrefix(name, "on") {
		return unsafe("event attribute")
	}
	// External targets are allowed only on relationships, where relationship()
	// admits them for clickable hyperlinks and nothing else.
	if name == "targetmode" && a.Value != "Internal" && (a.Value != "External" || !RelationshipPart(s.part)) {
		return unsafe("target mode")
	}
	if a.Name.Local == "base" && a.Name.Space == "http://www.w3.org/XML/1998/namespace" {
		return unsafe("xml:base")
	}
	// Unknown/unbound prefixes fail closed rather than being interpreted as xlink.
	if name == "href" {
		if a.Name.Space != XLinkNS {
			return unsafe("href namespace")
		}
		if openDocumentAnchor(e) && clickableAddress(a.Value) {
			return nil
		}
		if _, err := Resolve(s.part, a.Value, true, s.exists); err != nil {
			return unsafe("href target")
		}
		return nil
	}
	return nil
}

// openDocumentAnchor reports the elements OpenDocument writes a link with. Like a
// hyperlink relationship, they are followed on a click and never when the
// document opens; an image or an object with the same address is another element.
func openDocumentAnchor(e xml.StartElement) bool {
	return e.Name.Local == "a" && (e.Name.Space == odfTextNS || e.Name.Space == odfDrawingNS)
}

func (s *xmlState) relationship(e xml.StartElement) error {
	if e.Name.Space != RelationshipsNS {
		return ErrUnsafe
	}
	if s.depth == 1 {
		if e.Name.Local != "Relationships" {
			return ErrUnsafe
		}
		return nil
	}
	if s.depth != 2 || e.Name.Local != "Relationship" {
		return ErrUnsafe
	}
	if !relationshipAttributes(e) {
		return ErrUnsafe
	}
	if Attribute(e, "Type") == packageType || Attribute(e, "Type") == strictPackageType {
		return s.embeddedPackage(e)
	}
	if s.allowRelationship != nil && s.allowRelationship(e) {
		return nil
	}
	if ActiveRelationship(Attribute(e, "Type")) {
		return unsafe("relationship " + relationshipLabel(Attribute(e, "Type")))
	}
	if Attribute(e, "TargetMode") == "External" {
		if ExternalHyperlink(Attribute(e, "Type"), Attribute(e, "Target")) {
			return nil
		}
		return unsafe("external relationship " + relationshipLabel(Attribute(e, "Type")))
	}
	source, err := relationshipSource(s.part)
	if err != nil {
		return err
	}
	if _, err = ResolveRelationship(source, Attribute(e, "Target"), Attribute(e, "Type"), s.exists); err != nil {
		return unsafe("relationship target " + relationshipLabel(Attribute(e, "Type")))
	}
	return nil
}

func Attribute(e xml.StartElement, name string) string {
	for _, a := range e.Attr {
		if a.Name.Space == "" && a.Name.Local == name {
			return a.Value
		}
	}
	return ""
}

func ActiveRelationship(value string) bool {
	name, ok := relationshipTypeName(value)
	if !ok {
		return true
	}
	switch name {
	case "vbaproject", "vbaprojectsignature", "oleobject", "activex", "activexcontrol", "attachedtemplate", "externallink", "externallinkpath", "package":
		return true
	}
	return false
}

func relationshipSource(part string) (string, error) {
	if strings.EqualFold(part, "_rels/.rels") {
		return "", nil
	}
	dir := path.Dir(part)
	if path.Base(dir) != "_rels" {
		return "", ErrUnsafe
	}
	return path.Join(path.Dir(dir), path.Base(part)[:len(path.Base(part))-len(".rels")]), nil
}

func relationshipAttributes(e xml.StartElement) bool {
	if Attribute(e, "Id") == "" {
		return false
	}
	for _, a := range e.Attr {
		if a.Name.Space == "xmlns" || a.Name.Local == "xmlns" {
			continue
		}
		if a.Name.Space != "" {
			return false
		}
		switch a.Name.Local {
		case "Id", "Type", "Target", "TargetMode":
		default:
			return false
		}
	}
	return true
}

func relationshipTypeName(value string) (string, bool) {
	if value == "" || strings.TrimSpace(value) != value {
		return "", false
	}
	u, err := url.Parse(value)
	if err != nil || !canonicalTypeURI(u) {
		return "", false
	}
	name := path.Base(u.Path)
	if name == "." || name == "/" {
		return "", false
	}
	return strings.ToLower(name), true
}

// Relationship types are identifiers, not fetch destinations. Permit canonical
// HTTP(S) identifiers only, with no escaping or ignored suffixes to reinterpret.
func canonicalTypeURI(u *url.URL) bool {
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	return u.Host != "" && u.User == nil && u.Opaque == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && u.EscapedPath() == u.Path
}

const (
	hyperlinkType       = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
	strictHyperlinkType = "http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink"
)

const (
	packageType       = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/package"
	strictPackageType = "http://purl.oclc.org/ooxml/officeDocument/relationships/package"
)

// EmbeddedOfficePackage reports whether a package part is an Office document
// embedded for a chart or object (word/embeddings/Microsoft_Excel_Worksheet.xlsx).
// Callers must inspect its content with their own policy; macro-enabled and
// binary embeddings are not covered.
func EmbeddedOfficePackage(part string) bool {
	lower := strings.ToLower(part)
	if !strings.Contains("/"+lower, "/embeddings/") {
		return false
	}
	switch path.Ext(lower) {
	case ".xlsx", ".docx", ".pptx":
		return true
	}
	return false
}

// A package relationship is admitted only when it resolves, inside the
// package, to an embedded Office document.
func (s *xmlState) embeddedPackage(e xml.StartElement) error {
	if Attribute(e, "TargetMode") == "External" {
		return unsafe("external relationship package")
	}
	source, err := relationshipSource(s.part)
	if err != nil {
		return err
	}
	target, err := ResolveRelationship(source, Attribute(e, "Target"), Attribute(e, "Type"), s.exists)
	if err != nil || !EmbeddedOfficePackage(target) {
		return unsafe("relationship package")
	}
	return nil
}

// ExternalHyperlink reports whether an external relationship is a clickable web
// or mail link. Viewers follow it only when the user clicks; nothing is fetched
// when the document opens, unlike external images, templates or frames.
func ExternalHyperlink(kind, target string) bool {
	return (kind == hyperlinkType || kind == strictHyperlinkType) && clickableAddress(target)
}

func clickableAddress(target string) bool {
	if strings.TrimSpace(target) != target || strings.IndexFunc(target, unicode.IsControl) >= 0 {
		return false
	}
	u, err := url.Parse(target)
	if err != nil {
		return false
	}
	switch u.Scheme {
	case "http", "https":
		return u.Host != "" && u.User == nil
	case "mailto":
		return u.Opaque != ""
	}
	return false
}

// Word fields are ordinary in business documents (page numbers, tables of
// contents, cross references). Only field types known to compute or display
// local values are admitted; anything else, including DDE, INCLUDETEXT,
// INCLUDEPICTURE, IMPORT, LINK, DATABASE, EMBED, MACROBUTTON, PRINT and RD,
// is refused. The type is read as Word reads it: the first word of the
// instruction, ended by space, quote or backslash. Word may split it across
// runs, so instructions are collected per field.
var passiveFieldTypes = map[string]bool{}

func init() {
	for _, t := range strings.Fields(`ADDRESSBLOCK ADVANCE ASK AUTHOR AUTONUM AUTONUMLGL AUTONUMOUT
		AUTOTEXT AUTOTEXTLIST BARCODE BIBLIOGRAPHY BIDIOUTLINE CITATION COMMENTS COMPARE
		CREATEDATE DATE DISPLAYBARCODE DOCPROPERTY DOCVARIABLE EDITTIME EQ FILENAME FILESIZE
		FILLIN FORMCHECKBOX FORMDROPDOWN FORMTEXT GOTOBUTTON GREETINGLINE HYPERLINK IF INDEX
		INFO KEYWORDS LASTSAVEDBY LISTNUM MERGEBARCODE MERGEFIELD MERGEREC MERGESEQ NEXT
		NEXTIF NOTEREF NUMCHARS NUMPAGES NUMWORDS PAGE PAGEREF PRINTDATE PRIVATE QUOTE REF
		REVNUM SAVEDATE SECTION SECTIONPAGES SEQ SET SHAPE SKIPIF STYLEREF SUBJECT SYMBOL TA
		TC TEMPLATE TIME TITLE TOA TOC USERADDRESS USERINITIALS USERNAME XE`) {
		passiveFieldTypes[t] = true
	}
}

func fieldType(instr string) string {
	s := strings.TrimLeftFunc(instr, unicode.IsSpace)
	if end := strings.IndexFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == '"' || r == '\\' }); end >= 0 {
		s = s[:end]
	}
	return strings.ToUpper(s)
}

const maxFieldInstruction = 32 << 10

type fieldInstruction struct {
	text    strings.Builder
	checked bool
}

func (f *fieldInstruction) check() error {
	if f.checked {
		return nil
	}
	f.checked = true
	text := f.text.String()
	if strings.TrimSpace(text) == "" {
		return nil
	}
	// "=" starts a formula field (=SUM(ABOVE)). A type Word would read past a
	// leading quote or backslash is not guessed at: it comes out empty and fails.
	t := fieldType(text)
	if t != "" && (strings.HasPrefix(t, "=") || passiveFieldTypes[t]) {
		return nil
	}
	return unsafe("field " + label(t))
}

// unsafe names the rule that refused a document for logs and diagnostics. The
// detail is a rule name and at most a short sanitized token, never content.
func unsafe(rule string) error { return fmt.Errorf("%w: %s", ErrUnsafe, rule) }

// label keeps a short [a-z0-9._=-] token from document-controlled text.
func label(s string) string {
	s = strings.ToLower(s)
	var b strings.Builder
	for _, r := range s {
		if b.Len() >= 24 {
			break
		}
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || strings.ContainsRune("._=-", r) {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "?"
	}
	return b.String()
}

func relationshipLabel(kind string) string {
	if name, ok := relationshipTypeName(kind); ok {
		return label(name)
	}
	return "?"
}

func (s *xmlState) wordField(local string, e xml.StartElement) error {
	switch local {
	case "instrtext":
		s.instrText = true
	case "fldsimple":
		// Word reads w:instr; every instr spelling is checked so a second,
		// differently namespaced copy cannot hide the real one.
		for _, instr := range localAttributes(e, "instr") {
			f := fieldInstruction{}
			f.text.WriteString(instr)
			if err := f.check(); err != nil {
				return err
			}
		}
	case "fldchar":
		kinds := localAttributes(e, "fldCharType")
		if len(kinds) > 1 {
			return ErrUnsafe
		}
		if len(kinds) == 1 {
			return s.fieldChar(kinds[0])
		}
	}
	return nil
}

// localAttributes returns the values of attributes with this local name in any
// namespace: Word's own attributes are namespaced (w:instr, w:fldCharType).
func localAttributes(e xml.StartElement, name string) []string {
	var values []string
	for _, a := range e.Attr {
		if a.Name.Local == name {
			values = append(values, a.Value)
		}
	}
	return values
}

func (s *xmlState) fieldChar(kind string) error {
	switch kind {
	case "begin":
		// A field whose instruction starts with another field could take its
		// type from the inner result, which this lexical check cannot see.
		if n := len(s.fields); n > 0 && !s.fields[n-1].checked && fieldType(s.fields[n-1].text.String()) == "" {
			return ErrUnsafe
		}
		s.fields = append(s.fields, &fieldInstruction{})
	case "separate":
		if n := len(s.fields); n > 0 {
			return s.fields[n-1].check()
		}
	case "end":
		if n := len(s.fields); n > 0 {
			f := s.fields[n-1]
			s.fields = s.fields[:n-1]
			return f.check()
		}
	}
	return nil
}

func (s *xmlState) fieldText(t xml.CharData) error {
	f := &s.looseFields
	if n := len(s.fields); n > 0 {
		f = s.fields[n-1]
	}
	if f.checked {
		// Text after the instruction was checked (a nested field's result
		// region) still belongs to the outer instruction.
		return nil
	}
	if f.text.Len()+len(t) > maxFieldInstruction {
		return ErrUnsafe
	}
	f.text.Write(t)
	return nil
}

func (s *xmlState) closeFields() error {
	for _, f := range s.fields {
		if err := f.check(); err != nil {
			return err
		}
	}
	return s.looseFields.check()
}
