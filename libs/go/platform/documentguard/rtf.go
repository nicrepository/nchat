package documentguard

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
)

// RTF has no package to index: everything a viewer would run, fetch or embed is
// announced by a control word, so one pass over the control words decides
// (issue #1209). The rules are the ones the other formats already follow: no
// embedded objects, no external templates, sources or linked pictures, and only
// the field types that display local values.
const (
	// RTFHeader opens every RTF document.
	RTFHeader = `{\rtf1`

	maxRTFDepth    = 128
	maxRTFWord     = 32
	maxRTFDigits   = 10
	maxRTFCapture  = 256
	rtfBufferBytes = 64 << 10
)

// activeRTFWords load, link or run something, or carry a payload this check
// cannot read (bin). Every object control word starts with "obj" and is refused
// by that prefix.
var activeRTFWords = map[string]string{
	"template": "external template", "subdocument": "linked document", "filetbl": "linked document",
	"file": "linked document", "nextfile": "linked document",
	"mailmerge": "mail merge source", "mmconnectstr": "mail merge source", "mmconnectstrdata": "mail merge source",
	"mmdatasource": "mail merge source", "mmheadersource": "mail merge source", "mmquery": "mail merge source",
	"bin": "binary payload", "oleclsid": "object",
}

// rtfFormatting are the control words that may come before a field's type. They
// only change how the text looks. Anything else there could make the reader skip
// text (a destination it ignores, the fallback of an escaped character), and the
// type it acts on would not be the one read here.
var rtfFormatting = map[string]bool{}

func init() {
	for _, word := range strings.Fields(`rtlch ltrch fcs af afs ab ai aul alang f fs b i ul ulnone ulc cf cb
		chcbpat highlight strike caps scaps outl shad sub super nosupersub up dn webhidden plain
		lang langfe langnp langfenp noproof loch hich dbch cs insrsid charrsid delrsid rsid kerning
		expnd expndtw charscalex cgrid`) {
		rtfFormatting[word] = true
	}
}

// InspectRTF reads a whole RTF stream and refuses anything that is not passive
// text, layout and pictures. It fails closed on what it cannot follow.
func InspectRTF(ctx context.Context, source io.Reader) error {
	d := rtfDecoder{ctx: ctx, source: bufio.NewReaderSize(source, rtfBufferBytes)}
	header, err := d.source.Peek(len(RTFHeader))
	if err != nil || !bytes.Equal(header, []byte(RTFHeader)) {
		return d.fail(err, "rtf header")
	}
	for {
		b, err := d.next()
		if err != nil {
			return err
		}
		if err := d.token(b); err != nil {
			return err
		}
		if len(d.groups) == 0 {
			return d.trailer()
		}
	}
}

type rtfDecoder struct {
	ctx    context.Context
	source *bufio.Reader
	// groups has the text being read in each open group, or nil.
	groups []*rtfCapture
	read   int
}

// rtfCapture is a destination whose text decides whether the document is
// passive.
type rtfCapture struct {
	instruction fieldInstruction
	kind        rtfCaptureKind
	// limit is how many characters are read: past it, a field or a property is
	// refused, and a data store is judged.
	limit int
}

type rtfCaptureKind int

const (
	_            rtfCaptureKind = iota
	rtfField                    // the type of a field
	rtfProperty                 // the name of a drawing property
	rtfStoreData                // the class of the object in the data store
)

var rtfCaptures = map[string]rtfCaptureKind{"fldinst": rtfField, "sn": rtfProperty, "datastore": rtfStoreData}

func newRTFCapture(kind rtfCaptureKind) *rtfCapture {
	if kind == rtfStoreData {
		return &rtfCapture{kind: kind, limit: 2 * rtfStoreHeader}
	}
	return &rtfCapture{kind: kind, limit: maxRTFCapture}
}

func (c *rtfCapture) pending() bool { return c != nil && !c.instruction.checked }

func (c *rtfCapture) allows(word string) bool { return c.kind == rtfField && rtfFormatting[word] }

// add judges a destination as soon as it has what decides: what follows the type
// of a field is its arguments and its formatting, which may use any control word.
func (c *rtfCapture) add(char rune) error {
	c.instruction.text.WriteRune(char)
	if c.instruction.text.Len() >= c.limit {
		return c.full()
	}
	if c.kind == rtfField && strings.ContainsRune(" \t\"\\\u00a0", char) && strings.TrimSpace(c.instruction.text.String()) != "" {
		return c.finish()
	}
	return nil
}

func (c *rtfCapture) full() error {
	if c.kind != rtfStoreData {
		return unsafe("rtf instruction")
	}
	needed, err := rtfStoreNeeds(c.instruction.text.String())
	if err != nil {
		return err
	}
	if needed > c.limit {
		c.limit = needed
		return nil
	}
	return c.finish()
}

func (c *rtfCapture) finish() error {
	text := strings.ToLower(strings.TrimSpace(c.instruction.text.String()))
	switch c.kind {
	case rtfField:
		return c.instruction.check()
	case rtfProperty:
		// pibName, fillBlipName and lineFillBlipName name a picture outside the file.
		if text == "pibname" || strings.HasSuffix(text, "blipname") {
			return unsafe("rtf linked picture")
		}
	case rtfStoreData:
		if err := checkRTFStore(text); err != nil {
			return err
		}
	}
	c.instruction.checked = true
	return nil
}

func (d *rtfDecoder) fail(err error, rule string) error {
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("read rtf: %w", err)
	}
	return unsafe(rule)
}

func (d *rtfDecoder) next() (byte, error) {
	if d.read%rtfBufferBytes == 0 {
		if err := d.ctx.Err(); err != nil {
			return 0, err
		}
	}
	b, err := d.source.ReadByte()
	if err != nil {
		return 0, d.fail(err, "rtf not closed")
	}
	d.read++
	return b, nil
}

func (d *rtfDecoder) capture() *rtfCapture {
	if len(d.groups) == 0 {
		return nil
	}
	return d.groups[len(d.groups)-1]
}

func (d *rtfDecoder) token(b byte) error {
	switch b {
	case '{':
		if len(d.groups) == maxRTFDepth {
			return unsafe("rtf nesting")
		}
		d.groups = append(d.groups, d.capture())
		return nil
	case '}':
		return d.closeGroup()
	case '\\':
		return d.control()
	case '\r', '\n':
		return nil
	default:
		return d.text(rune(b))
	}
}

func (d *rtfDecoder) closeGroup() error {
	closed := d.capture()
	d.groups = d.groups[:len(d.groups)-1]
	if !closed.pending() || closed == d.capture() {
		return nil
	}
	return closed.finish()
}

func (d *rtfDecoder) text(char rune) error {
	if capture := d.capture(); capture.pending() {
		return capture.add(char)
	}
	return nil
}

func (d *rtfDecoder) control() error {
	b, err := d.next()
	if err != nil {
		return err
	}
	if !rtfLetter(b) {
		return d.symbol(b)
	}
	word := make([]byte, 0, maxRTFWord)
	for ; rtfLetter(b); b, err = d.next() {
		if err != nil {
			return err
		}
		if len(word) == maxRTFWord {
			return unsafe("rtf control word")
		}
		word = append(word, b)
	}
	if err != nil {
		return err
	}
	if err := d.skipParameter(b); err != nil {
		return err
	}
	return d.word(strings.ToLower(string(word)))
}

// skipParameter reads the number after a control word, whose first byte is b,
// and the one space that may end the word.
func (d *rtfDecoder) skipParameter(b byte) error {
	for count := 0; b >= '0' && b <= '9' || b == '-' && count == 0; count++ {
		if count > maxRTFDigits {
			return unsafe("rtf parameter")
		}
		var err error
		if b, err = d.next(); err != nil {
			return err
		}
	}
	if b == ' ' {
		return nil
	}
	d.read--
	return d.source.UnreadByte()
}

func (d *rtfDecoder) word(word string) error {
	if strings.HasPrefix(word, "obj") {
		return unsafe("rtf object")
	}
	if rule, active := activeRTFWords[word]; active {
		return unsafe("rtf " + rule)
	}
	if capture := d.capture(); capture.pending() && !capture.allows(word) {
		return unsafe("rtf instruction")
	}
	if kind, decides := rtfCaptures[word]; decides {
		d.groups[len(d.groups)-1] = newRTFCapture(kind)
	}
	return nil
}

func (d *rtfDecoder) symbol(b byte) error {
	switch b {
	case '\'', '*':
		// No writer escapes the letters of a field type or a property name.
		if d.capture().pending() {
			return unsafe("rtf instruction")
		}
		if b == '*' {
			return nil
		}
		return d.hex()
	case '~':
		return d.text('\u00a0')
	case '\r', '\n':
		return d.text(' ')
	default:
		return d.text(rune(b))
	}
}

// hex checks the two digits of an escaped character: a brace read as a digit
// would leave the groups counted here different from the reader's.
func (d *rtfDecoder) hex() error {
	for range 2 {
		b, err := d.next()
		if err != nil {
			return err
		}
		if !strings.ContainsRune("0123456789abcdefABCDEF", rune(b)) {
			return unsafe("rtf character")
		}
	}
	return nil
}

// trailer refuses anything after the document: a reader ignores it, and it is
// where a second file is hidden.
func (d *rtfDecoder) trailer() error {
	for {
		b, err := d.source.ReadByte()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read rtf: %w", err)
		}
		if b != 0 && b != ' ' && b != '\t' && b != '\r' && b != '\n' {
			return unsafe("rtf trailing data")
		}
	}
}

func rtfLetter(b byte) bool { return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' }
