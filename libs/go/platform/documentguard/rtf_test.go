package documentguard

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func rtf(body string) string {
	return `{\rtf1\ansi\ansicpg1252\deff0{\fonttbl{\f0 Arial;}}` + body + "}"
}

var (
	saxReader5 = []byte("\xec\x69\xd9\x88\x8b\x8b\x3d\x4c\x85\x9e\xaf\x6c\xd1\x58\xbe\x0f")
	saxReader6 = []byte("\x0c\x6a\xd9\x88\x92\xf1\xd4\x11\xa6\x5f\x00\x40\x96\x32\x51\xe5")
)

// storeHeader is the start of the store Word writes, up to the compound file's header.
func storeHeader(version string, shift uint16, sector uint32) string {
	header := make([]byte, 512)
	copy(header, "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
	binary.LittleEndian.PutUint16(header[30:], shift)
	binary.LittleEndian.PutUint32(header[48:], sector)
	wrapper := "\x01\x05\x00\x00\x02\x00\x00\x00\x18\x00\x00\x00Msxml2.SAXXMLReader." + version + ".0\x00" +
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x0e\x00\x00"
	return hex.EncodeToString([]byte(wrapper)) + hex.EncodeToString(header)
}

func wordStore(version string, class []byte, shift uint16, sector uint32) string {
	file := make([]byte, (int(sector)+2)<<shift)
	root := file[(int(sector)+1)<<shift:]
	root[66] = 5
	copy(root[80:], class)
	return storeHeader(version, shift, sector) + hex.EncodeToString(file[512:])
}

func TestInspectRTFAdmitsPassiveDocuments(t *testing.T) {
	for name, document := range map[string]string{
		"plain":        rtf(`\pard Presta\'e7\'e3o de servi\u231?os\par`),
		"trailing NUL": rtf(`text`) + "\r\n\x00",
		"escaped brace": rtf(`a \{ b \} c \\ d \~ e \- f \_ g \
h`),
		// How Word writes a link: formatting first, and binary data after it.
		"link": rtf(`{\field\fldedit{\*\fldinst {\rtlch\fcs1 \af0 \ltrch\fcs0 \insrsid42 HYPERLINK "https://example.com/a?b=1"}` +
			`{\rtlch \insrsid42 {\*\datafield 00d0c9ea79f9bace118c8200aa004ba90b02000000}}}{\fldrslt {\ul\cf1 link}}}`),
		"page number":       rtf(`{\field{\*\fldinst PAGE}{\fldrslt 1}}`),
		"formula":           rtf(`{\field{\*\fldinst =SUM(ABOVE)}{\fldrslt 3}}`),
		"split type":        rtf(`{\field{\*\fldinst {\b NUM}{\i PAGES }\\* MERGEFORMAT}{\fldrslt 3}}`),
		"nested field":      rtf(`{\field{\*\fldinst TOC \\o {\field{\*\fldinst PAGE}{\fldrslt 1}}}{\fldrslt x}}`),
		"empty field":       rtf(`{\field{\*\fldinst }{\fldrslt x}}`),
		"picture":           rtf(`{\*\shppict{\pict{\*\picprop{\sp{\sn fLayoutInCell}{\sv 1}}}\picw10\pngblip 89504e47}}{\nonshppict{\pict\wmetafile8 0100}}`),
		"word data":         rtf(`{\*\themedata 504b0304}{\*\latentstyles\lsdstimax376}`),
		"word xml store":    rtf(`{\*\datastore ` + wordStore(`6`, saxReader6, 9, 1) + `}`),
		"word 2007 store":   rtf(`{\*\datastore ` + strings.ToUpper(wordStore(`5`, saxReader5, 9, 1)) + `}`),
		"store, no class":   rtf(`{\*\datastore ` + wordStore(`6`, make([]byte, 16), 9, 1) + `}`),
		"store, far sector": rtf(`{\*\datastore ` + wordStore(`6`, saxReader6, 12, 40) + `}`),
	} {
		t.Run(name, func(t *testing.T) {
			if err := InspectRTF(context.Background(), strings.NewReader(document)); err != nil {
				t.Fatalf("InspectRTF = %v", err)
			}
		})
	}
}

func TestInspectRTFRefusesActiveAndUnreadableDocuments(t *testing.T) {
	field := func(instruction string) string { return rtf(`{\field{\*\fldinst ` + instruction + `}{\fldrslt x}}`) }
	for name, document := range map[string]string{
		"empty":                   "",
		"other content":           "plain words",
		"loose header":            `{\rt plain}`,
		"not closed":              `{\rtf1 text`,
		"cut control word":        `{\rtf1 \pa`,
		"cut character":           `{\rtf1 \'e`,
		"bad character":           rtf(`\'zz`),
		"trailing data":           rtf(`text`) + "PK\x03\x04",
		"second document":         rtf(`text`) + rtf(`text`),
		"nesting":                 `{\rtf1` + strings.Repeat("{", 200) + strings.Repeat("}", 201),
		"long word":               rtf(`\` + strings.Repeat("a", 33)),
		"long parameter":          rtf(`\li123456789012`),
		"object":                  rtf(`{\object\objemb{\*\objclass Package}{\*\objdata 0105}}`),
		"object data":             rtf(`{\*\OBJDATA 0105000002000000}`),
		"object update":           rtf(`\objupdate`),
		"object class":            rtf(`{\*\oleclsid 00020900-0000-0000-C000-000000000046}`),
		"object in the store":     rtf(`{\*\datastore ` + strings.Replace(wordStore(`6`, saxReader6, 9, 1), hex.EncodeToString([]byte("SAXXMLReader")), hex.EncodeToString([]byte("PackagePacka")), 1) + `}`),
		"class of another object": rtf(`{\*\datastore ` + wordStore(`6`, []byte("Equation.3 class"), 9, 1) + `}`),
		"class of another reader": rtf(`{\*\datastore ` + wordStore(`6`, saxReader5, 9, 1) + `}`),
		"store, root too far":     rtf(`{\*\datastore ` + storeHeader(`6`, 9, 1<<16) + `}`),
		"store, root nowhere":     rtf(`{\*\datastore ` + storeHeader(`6`, 9, 0xfffffffe) + `}`),
		"store, odd sectors":      rtf(`{\*\datastore ` + storeHeader(`6`, 3, 1) + `}`),
		"store, not hexadecimal":  rtf(`{\*\datastore ` + strings.Repeat("zz", 600) + `}`),
		"cut store":               rtf(`{\*\datastore 0105000002000000}`),
		"cut root":                rtf(`{\*\datastore ` + wordStore(`6`, saxReader6, 9, 1)[:2*(rtfStoreHeader+520)] + `}`),
		"empty store":             rtf(`{\*\datastore}`),
		"escaped store":           rtf(`{\*\datastore 01050000\'30200}`),
		"binary":                  rtf(`{\pict\bin4 {}}}}`),
		"template":                rtf(`{\*\template http://example.com/a.dotm}`),
		"linked document":         rtf(`{\*\filetbl{\file\fid1 C:\\a.rtf}}`),
		"mail merge":              rtf(`{\*\mailmerge{\mmdatasource C:\\a.mdb}}`),
		"linked picture":          rtf(`{\shp{\sp{\sn pibName}{\sv \\\\host\\a.png}}}`),
		"linked fill":             rtf(`{\sp{\sn fillBlip}}{\sp{\sn {fill}BlipName}{\sv x}}`),
		"escaped property":        rtf(`{\sp{\sn p\'69bName}{\sv x}}`),
		"hidden property":         rtf(`{\sp{\sn p{\comment x}ibName}{\sv x}}`),
		"dde":                     field(`DDEAUTO c:\\windows\\system32\\cmd.exe "/k calc"`),
		"lower case dde":          field(`dde cmd`),
		"remote picture":          field(`INCLUDEPICTURE "http://example.com/a.png" \\d`),
		"remote text":             field(`INCLUDETEXT "http://example.com/a.rtf"`),
		"macro button":            field(`MACROBUTTON Run click`),
		"split dde":               field(`{\b D}{\i DE}AUTO cmd`),
		"escaped dde":             field(`\'44\'44\'45 cmd`),
		"unicode dde":             field(`\uc0\u68\u68\u69 cmd`),
		"quoted type":             field(`"DDE" cmd`),
		// A reader drops the fallback of an escaped character: this one reads DDE.
		"skipped fallback": field(`\uc11\u68 ISPLAYBARCO\uc0\u68 \u69 cmd`),
		// A reader skips these groups and would act on DDE.
		"type in a comment":   field(`{\comment PAGE }DDE cmd`),
		"type in unknown":     field(`{\*\unknown PAGE }DDE cmd`),
		"type in data":        field(`{\*\datafield PAGE }DDE cmd`),
		"type in inner field": field(`{\field{\*\fldinst PAGE}{\fldrslt DDE}} cmd`),
		"inner dde":           field(`IF {\field{\*\fldinst DDE cmd}{\fldrslt x}}`),
		"second instruction":  field(`PAGE \fldinst DDE cmd`),
		"endless type":        field(strings.Repeat("A", 400)),
	} {
		t.Run(name, func(t *testing.T) {
			if err := InspectRTF(context.Background(), strings.NewReader(document)); !errors.Is(err, ErrUnsafe) {
				t.Fatalf("InspectRTF = %v, want ErrUnsafe", err)
			}
		})
	}
}

func TestInspectRTFReportsReadFailuresAsTheirOwn(t *testing.T) {
	broken := errors.New("storage failed")
	for name, source := range map[string]io.Reader{
		"header":  iotest.ErrReader(broken),
		"body":    io.MultiReader(strings.NewReader(`{\rtf1 text`), iotest.ErrReader(broken)),
		"trailer": io.MultiReader(strings.NewReader(`{\rtf1 text}`), iotest.ErrReader(broken)),
	} {
		t.Run(name, func(t *testing.T) {
			if err := InspectRTF(context.Background(), source); !errors.Is(err, broken) || errors.Is(err, ErrUnsafe) {
				t.Fatalf("InspectRTF = %v", err)
			}
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := InspectRTF(ctx, strings.NewReader(rtf(`text`))); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled inspection = %v", err)
	}
}

// Whatever the input, the inspection ends and never panics.
func FuzzInspectRTF(f *testing.F) {
	f.Add(rtf(`{\field{\*\fldinst {\b PAGE}}{\fldrslt 1}}`))
	f.Add(rtf(`{\*\datastore ` + wordStore(`6`, saxReader6, 9, 1) + `}`))
	f.Add(rtf(`{\sp{\sn pib}{\sv {\pict 00}}}\'e7\u-10179?`))
	f.Fuzz(func(t *testing.T, document string) {
		err := InspectRTF(context.Background(), strings.NewReader(document))
		if err != nil && !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}
