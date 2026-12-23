package filepolicy

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"io/fs"
	"math"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/nicrepository/nchat/libs/go/platform/documentguard"
)

// ZIP's ReaderAt adapter is deliberately sequential. No caller may share this
// cursor; archive/zip reads entries one at a time here.
type seekReaderAt struct{ source io.ReadSeeker }

func (r seekReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if _, err := r.source.Seek(off, io.SeekStart); err != nil {
		return 0, err
	}
	n, err := io.ReadFull(r.source, p)
	if errors.Is(err, io.ErrUnexpectedEOF) {
		err = io.EOF
	}
	return n, err
}

type containerLimits struct {
	// unicodePath admits the Info-ZIP Unicode Path field (plain ZIP only:
	// Office and OpenDocument part names are ASCII by specification).
	unicodePath       bool
	maxContainerBytes uint64
	maxExpandedBytes  uint64
	maxEntries        uint32
	maxExpansionRatio uint64
}

func limitsForStrategy(s Strategy) containerLimits {
	if s == ZIP {
		return containerLimits{
			unicodePath:       true,
			maxContainerBytes: uint64(MaxContainerBytes),
			maxExpandedBytes:  MaxExpandedBytes,
			maxEntries:        uint32(MaxEntries),
			maxExpansionRatio: MaxExpansionRatio,
		}
	}
	return containerLimits{
		maxContainerBytes: uint64(MaxOfficeContainerBytes),
		maxExpandedBytes:  MaxOfficeExpandedBytes,
		maxEntries:        uint32(MaxOfficeEntries),
		maxExpansionRatio: MaxOfficeExpansionRatio,
	}
}

type zipInspection struct {
	reader    io.ReaderAt
	files     map[string]*zip.File
	order     []*zip.File
	directory int64
	expanded  uint64
	limits    containerLimits
	// External hyperlink relationship Ids per source part. They may only be
	// referenced by click-only elements (see clickOnlyLinks).
	externalLinks map[string]map[string]bool
	// Workbook external-link parts (and their relationships) admitted by
	// workbookLink, which inspectEntry does not judge a second time.
	externalLinkParts map[string]bool
	// Lower-cased Unicode Path alternates, by lower-cased header name: they
	// share the uniqueness index with header names, and the local header must
	// carry the same one as the central directory.
	alternates map[string]string
	// externalBookIDs is the externalBook r:id of each admitted link part, and
	// externalLinkPathIDs the admitted externalLinkPath Ids per link rels part.
	externalBookIDs     map[string]string
	externalLinkPathIDs map[string]map[string]bool
}

func inspectZIP(ctx context.Context, r io.ReadSeeker, size int64, f Format, p Profiles) error {
	limits := limitsForStrategy(f.Strategy)
	if size < 0 || uint64(size) > limits.maxContainerBytes {
		return errBudget
	}
	z, err := openZIP(r, size, limits)
	if err != nil {
		return err
	}
	if f.Strategy == ZIP {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, zipInspectionTimeout(z.expanded, len(z.order)))
		defer cancel()
	}
	if err = z.checkLayout(); err != nil {
		return err
	}
	switch f.Strategy {
	case OOXML:
		err = z.validateOOXML(ctx, f)
	case ODF:
		err = z.validateODF(ctx, f)
	}
	if err != nil {
		return err
	}
	return z.inspectEntries(ctx, f, p)
}

func openZIP(r io.ReadSeeker, size int64, limits containerLimits) (*zipInspection, error) {
	if size < 22 {
		return nil, errStructure
	}
	ra := seekReaderAt{r}
	var end [22]byte
	if _, err := ra.ReadAt(end[:], size-22); err != nil {
		return nil, err
	}
	if !bytes.Equal(end[:4], []byte{'P', 'K', 5, 6}) {
		return nil, errStructure
	}
	count := binary.LittleEndian.Uint16(end[10:12])
	if uint32(count) > limits.maxEntries {
		return nil, errZIPTooManyEntries
	}
	if !validZIPEnd(end[:], size, limits) {
		return nil, errStructure
	}
	zr, err := zip.NewReader(ra, size)
	if err != nil {
		return nil, errStructure
	}
	if len(zr.File) != int(count) || count == 0 {
		return nil, errStructure
	}
	z := &zipInspection{reader: ra, files: make(map[string]*zip.File), externalLinkParts: map[string]bool{}, alternates: map[string]string{}, externalBookIDs: map[string]string{}, externalLinkPathIDs: map[string]map[string]bool{}, order: zr.File, directory: int64(binary.LittleEndian.Uint32(end[16:20])), limits: limits}
	if err = z.index(); err != nil {
		return nil, err
	}
	return z, nil
}

func validZIPEnd(b []byte, size int64, limits containerLimits) bool {
	// No split disks, ZIP64 or archive comments. Refusing alternate directory
	// interpretations prevents parser-differential ambiguity.
	return binary.LittleEndian.Uint32(b[4:8]) == 0 &&
		binary.LittleEndian.Uint32(b[12:16]) <= limits.maxEntries*uint32(46+MaxNameBytes+1024+MaxNameBytes) &&
		binary.LittleEndian.Uint16(b[8:10]) == binary.LittleEndian.Uint16(b[10:12]) &&
		binary.LittleEndian.Uint16(b[20:22]) == 0 &&
		int64(binary.LittleEndian.Uint32(b[12:16]))+int64(binary.LittleEndian.Uint32(b[16:20])) == size-22
}

func (z *zipInspection) index() error {
	var expanded uint64
	for _, f := range z.order {
		if !safeEntryName(f.Name) {
			return errStructure
		}
		name := strings.ToLower(f.Name)
		if z.files[name] != nil || z.alternateTaken(name) {
			return errStructure
		}
		alternate, err := entryMetadata(f, z.limits)
		if err != nil {
			return err
		}
		if alternate != "" {
			lower := strings.ToLower(alternate)
			if lower != name && (z.files[lower] != nil || z.alternateTaken(lower)) {
				return errStructure
			}
			z.alternates[name] = lower
		}
		if f.UncompressedSize64 > z.limits.maxExpandedBytes || expanded > z.limits.maxExpandedBytes-f.UncompressedSize64 {
			return errZIPExpandedTooLarge
		}
		expanded += f.UncompressedSize64
		z.files[name] = f
	}
	z.expanded = expanded
	return nil
}

func (z *zipInspection) alternateTaken(lower string) bool {
	for _, a := range z.alternates {
		if a == lower {
			return true
		}
	}
	return false
}

func safeEntryName(name string) bool {
	if len(name) > MaxNameBytes || !utf8.ValidString(name) {
		return false
	}
	if invalidEntryPrefix(name) {
		return false
	}
	trim := strings.TrimSuffix(name, "/")
	if !fs.ValidPath(trim) || path.Clean(trim) != trim {
		return false
	}
	// Windows drops trailing dots and spaces when it creates a name, so
	// "run.bat." would be classified by one extension and land as another.
	for component := range strings.SplitSeq(trim, "/") {
		if strings.HasSuffix(component, ".") || strings.HasSuffix(component, " ") {
			return false
		}
	}
	for _, r := range name {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Mn, r) {
			return false
		}
	}
	return true
}

func entryMetadata(f *zip.File, limits containerLimits) (string, error) {
	if unsupportedZIPEncoding(f) {
		return "", fmt.Errorf("%w: zip entry encoding flags 0x%04x method %d", errOpaque, f.Flags, f.Method)
	}
	if f.Mode().Type() != 0 && !f.Mode().IsDir() {
		return "", errActive
	}
	if err := zipEntryBudgetWithLimits(f, limits); err != nil {
		return "", err
	}
	if f.FileInfo().IsDir() && (f.CompressedSize64 != 0 || f.UncompressedSize64 != 0 || f.CRC32 != 0) {
		return "", errStructure
	}
	return validateZIPExtra(f.Extra, f.Name, limits.unicodePath)
}

// validateZIPExtra admits the extra fields that carry no alternate meaning and
// returns the Unicode Path alternate name, if the container honours one.
func validateZIPExtra(extra []byte, name string, unicodePath bool) (string, error) {
	alternate := ""
	for len(extra) > 0 {
		if len(extra) < 4 {
			return "", errStructure
		}
		kind := binary.LittleEndian.Uint16(extra[:2])
		size := int(binary.LittleEndian.Uint16(extra[2:4]))
		if size > len(extra)-4 {
			return "", errStructure
		}
		// Timestamp, Unix UID/GID, NTFS timestamps and the Microsoft Open
		// Packaging growth hint (0xa220, padding Office reserves to rewrite a
		// part in place) carry no alternate name, encryption or ZIP64
		// interpretation. Every other extension is opaque.
		switch kind {
		case 0x5455, 0x7875, 0x000a, 0xa220:
		case 0x7075:
			// Info-ZIP Unicode Path: what Windows tools and 7-Zip write for
			// accented names. Extractors that honour it show and create this
			// name instead of the header's, so it has to pass every rule the
			// header name passed and still classify the same way.
			if !unicodePath || alternate != "" || !validUnicodePath(extra[4:4+size], name) {
				return "", fmt.Errorf("%w: zip extra field 0x%04x", errOpaque, kind)
			}
			alternate = string(extra[9 : 4+size])
		default:
			return "", fmt.Errorf("%w: zip extra field 0x%04x", errOpaque, kind)
		}
		extra = extra[4+size:]
	}
	return alternate, nil
}

func (z *zipInspection) checkLayout() error {
	sort.Slice(z.order, func(i, j int) bool { a, _ := z.order[i].DataOffset(); b, _ := z.order[j].DataOffset(); return a < b })
	var next int64
	for _, f := range z.order {
		offset, err := f.DataOffset()
		if err != nil {
			return errStructure
		}
		end, err := z.localEntry(f, next, offset)
		if err != nil {
			return err
		}
		next = end
	}
	if next != z.directory {
		return errStructure
	}
	return nil
}

func (z *zipInspection) localEntry(f *zip.File, start, offset int64) (int64, error) {
	var h [30]byte
	if _, err := z.reader.ReadAt(h[:], start); err != nil {
		return 0, err
	}
	if !bytes.Equal(h[:4], []byte{'P', 'K', 3, 4}) {
		return 0, errStructure
	}
	nameLen := int64(binary.LittleEndian.Uint16(h[26:28]))
	extraLen := int64(binary.LittleEndian.Uint16(h[28:30]))
	if !matchingLocalGeometry(f.Name, start, offset, nameLen, extraLen) {
		return 0, errStructure
	}
	name := make([]byte, nameLen)
	if _, err := z.reader.ReadAt(name, start+30); err != nil {
		return 0, err
	}
	if !matchingLocalHeader(f, h[:], name) {
		return 0, errStructure
	}
	if err := z.localExtra(start+30+nameLen, extraLen, f.Name); err != nil {
		return 0, err
	}
	end, err := compressedEnd(offset, f.CompressedSize64, z.directory, z.limits.maxContainerBytes)
	if err != nil {
		return 0, err
	}
	if f.Flags&8 != 0 {
		return z.descriptor(f, end)
	}
	if !matchingLocalSizes(f, h[:]) {
		return 0, errStructure
	}
	return end, nil
}

func (z *zipInspection) localExtra(offset, size int64, name string) error {
	extra := make([]byte, size)
	if _, err := z.reader.ReadAt(extra, offset); err != nil {
		return err
	}
	alternate, err := validateZIPExtra(extra, name, z.limits.unicodePath)
	if err != nil {
		return err
	}
	if strings.ToLower(alternate) != z.alternates[strings.ToLower(name)] {
		return errStructure
	}
	return nil
}

func (z *zipInspection) descriptor(f *zip.File, start int64) (int64, error) {
	var b [16]byte
	if _, err := z.reader.ReadAt(b[:], start); err != nil {
		return 0, err
	}
	if !bytes.Equal(b[:4], []byte{'P', 'K', 7, 8}) {
		return 0, errStructure
	}
	if binary.LittleEndian.Uint32(b[4:8]) != f.CRC32 || uint64(binary.LittleEndian.Uint32(b[8:12])) != f.CompressedSize64 || uint64(binary.LittleEndian.Uint32(b[12:16])) != f.UncompressedSize64 {
		return 0, errStructure
	}
	return start + 16, nil
}

func (z *zipInspection) inspectEntries(ctx context.Context, format Format, p Profiles) error {
	for _, f := range z.order {
		if f.FileInfo().IsDir() {
			continue
		}
		if err := z.inspectEntry(ctx, f, format, p); err != nil {
			return err
		}
	}
	return nil
}

func (z *zipInspection) readEntry(ctx context.Context, f *zip.File) ([]byte, error) {
	return z.readEntryLimit(ctx, f, MaxTextBytes)
}

func (z *zipInspection) readEntryLimit(ctx context.Context, f *zip.File, limit int64) ([]byte, error) {
	if limit <= 0 {
		return nil, errBudget
	}
	if f.UncompressedSize64 > uint64(limit) {
		return nil, errZIPEntryTooLarge
	}
	raw, err := f.OpenRaw()
	if err != nil {
		return nil, errStructure
	}
	compressed := &zipCompressedReader{source: contextReader{ctx, raw}}
	reader, closeReader := zipDecoder(f.Method, compressed)
	defer closeReader()
	b, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, errStructure
	}
	if int64(len(b)) > limit {
		return nil, errZIPEntryTooLarge
	}
	if uint64(len(b)) != f.UncompressedSize64 || compressed.count != f.CompressedSize64 || crc32.ChecksumIEEE(b) != f.CRC32 {
		return nil, errStructure
	}
	return b, nil
}

// ReadByte prevents flate from reading beyond its end marker. Counting raw
// bytes then detects hidden trailing data inside the compressed entry.
type zipCompressedReader struct {
	source io.Reader
	count  uint64
}

func (r *zipCompressedReader) Read(p []byte) (int, error) {
	n, err := r.source.Read(p)
	if n > 0 {
		r.count += uint64(n)
	}
	return n, err
}
func (r *zipCompressedReader) ReadByte() (byte, error) {
	var b [1]byte
	_, err := io.ReadFull(r, b[:])
	return b[0], err
}
func zipDecoder(method uint16, r *zipCompressedReader) (io.Reader, func()) {
	if method == zip.Deflate {
		decoder := flate.NewReader(r)
		return decoder, func() { _ = decoder.Close() }
	}
	return r, func() {}
}

func (z *zipInspection) inspectEntry(ctx context.Context, f *zip.File, format Format, p Profiles) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if format.Strategy == ZIP {
		return z.inspectZIPArchiveEntry(ctx, f, p)
	}
	if format.Strategy == OOXML && z.validatedExternalLink(f.Name) {
		return nil
	}
	b, err := z.readEntry(ctx, f)
	if err != nil {
		return err
	}
	if format.Strategy == OOXML && documentguard.EmbeddedOfficePackage(f.Name) {
		return inspectEmbeddedPackage(ctx, f.Name, b, p)
	}
	if bytes.HasPrefix(b, []byte("PK")) || dangerousHead(b) {
		return fmt.Errorf("%w: nested archive or executable in %s", errActive, partLabel(f.Name))
	}
	if err := inspectOfficePart(ctx, f.Name, b, format.ID, z.hasPart, z.admittedLinkRelationship(f.Name)); err != nil {
		return err
	}
	return clickOnlyLinks(ctx, b, z.externalLinks[strings.ToLower(f.Name)])
}

func (z *zipInspection) inspectZIPArchiveEntry(ctx context.Context, f *zip.File, p Profiles) error {
	entryFormat, ok := byName(f.Name)
	if !ok {
		ext := strings.ToLower(path.Ext(f.Name))
		if slices.Contains(blocked, ext) {
			return fmt.Errorf("%w: blocked archive member %s", errActive, partLabel(f.Name))
		}
		// Passive source and configuration formats the catalog has no entry
		// for (.abap, .prop, .iflw, .gitignore, a Makefile) are judged by
		// their content; every other unknown or restricted extension stays
		// opaque.
		if _, isRestricted := restricted[ext]; isRestricted || !archivePassiveText[ext] {
			return fmt.Errorf("%w: archive member %s", errOpaque, partLabel(f.Name))
		}
		return z.inspectUnknownMember(ctx, f, p)
	}
	if entryFormat.Strategy == ZIP {
		return fmt.Errorf("%w: archive member %s", errOpaque, partLabel(f.Name))
	}
	if containerStrategy(entryFormat.Strategy) {
		return z.inspectNestedDocument(ctx, f, entryFormat, p)
	}
	if !enabled(entryFormat, p) {
		return fmt.Errorf("%w: archive member %s %s (profile disabled)", errOpaque, partLabel(f.Name), Disabled)
	}
	if entryFormat.Strategy == Text || entryFormat.Strategy == Delimited {
		return z.inspectZIPStreamEntry(ctx, f, entryFormat)
	}
	b, err := z.readEntry(ctx, f)
	if err != nil {
		return err
	}
	if bytes.HasPrefix(b, []byte("PK")) || dangerousHead(b) {
		return fmt.Errorf("%w: nested archive or executable in %s", errActive, partLabel(f.Name))
	}
	return inspectArchiveLeaf(ctx, f.Name, b, p)
}

func (z *zipInspection) inspectZIPStreamEntry(ctx context.Context, f *zip.File, entryFormat Format) error {
	raw, err := f.OpenRaw()
	if err != nil {
		return errStructure
	}
	compressed := &zipCompressedReader{source: contextReader{ctx, raw}}
	reader, closeReader := zipDecoder(f.Method, compressed)
	defer closeReader()
	crc := crc32.NewIEEE()
	if f.UncompressedSize64 > math.MaxInt64 {
		return errZIPExpandedTooLarge
	}
	expectedSize := int64(f.UncompressedSize64)
	limited := io.LimitReader(io.TeeReader(reader, crc), expectedSize+1)
	head := make([]byte, min(expectedSize, 512))
	hn, headErr := io.ReadFull(limited, head)
	if headErr != nil && !errors.Is(headErr, io.EOF) && !errors.Is(headErr, io.ErrUnexpectedEOF) {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return errStructure
	}
	head = head[:hn]
	if bytes.HasPrefix(head, []byte("PK")) || dangerousHead(head) {
		return fmt.Errorf("%w: nested archive or executable in %s", errActive, partLabel(f.Name))
	}
	if expectedSize == 0 || !textSignature(head, entryFormat.Strategy) {
		return fmt.Errorf("%w: archive member %s %s", errOpaque, partLabel(f.Name), Invalid)
	}
	stream := io.MultiReader(bytes.NewReader(head), limited)
	if entryFormat.Strategy == Text {
		err = inspectPlainText(ctx, stream, expectedSize)
	} else {
		err = validateDelimitedStream(ctx, stream, expectedSize, entryFormat.ID)
	}
	if err != nil {
		return err
	}
	if compressed.count != f.CompressedSize64 || crc.Sum32() != f.CRC32 {
		return errStructure
	}
	return nil
}

// inspectNestedDocument admits an Office or OpenDocument file inside a ZIP: one
// level of nesting, read within the Office container ceiling and inspected by
// the same rules a top-level upload of it meets, under the parent's deadline.
// An archive inside the archive stays refused.
func (z *zipInspection) inspectNestedDocument(ctx context.Context, f *zip.File, entryFormat Format, p Profiles) error {
	if !enabled(entryFormat, p) {
		return fmt.Errorf("%w: archive member %s %s (profile disabled)", errOpaque, partLabel(f.Name), Disabled)
	}
	b, err := z.readEntryLimit(ctx, f, MaxOfficeContainerBytes)
	if err != nil {
		return err
	}
	result, err := Inspect(ctx, bytes.NewReader(b), int64(len(b)), f.Name, "", p)
	if err != nil {
		return err
	}
	if result.Decision != Allow {
		return fmt.Errorf("%w: archive member %s %s (%s)", errOpaque, partLabel(f.Name), result.Code, result.Detail)
	}
	return nil
}

// archivePassiveText are extensions the catalog has no format for whose files
// are source, configuration or integration artefacts no desktop runs on a
// double click: inside a ZIP they are admitted when their content passes the
// XML or plain-text inspection. "" is a name without an extension (Makefile,
// LICENSE); dotfiles carry their whole name as the extension.
var archivePassiveText = map[string]bool{
	"": true,
	// SAP ABAP, CPI and integration artefacts.
	".abap": true, ".prop": true, ".properties": true, ".iflw": true, ".xsd": true, ".wsdl": true,
	".mf": true, ".mmap": true, ".opmap": true, ".edmx": true, ".xsl": true, ".xslt": true,
	".groovy": true, ".gsh": true, ".cds": true, ".hdbcds": true, ".hdbview": true, ".hdbprocedure": true,
	// Source code that needs a compiler or an explicit runtime.
	".java": true, ".kt": true, ".scala": true, ".c": true, ".h": true, ".cpp": true, ".hpp": true,
	".cs": true, ".go": true, ".rs": true, ".swift": true, ".ts": true, ".tsx": true, ".jsx": true,
	".vue": true, ".css": true, ".scss": true, ".less": true, ".sql": true, ".graphql": true, ".proto": true,
	// Configuration, logs and project metadata.
	// No .ini: Explorer reads a folder's desktop.ini (icon, CLSID) when it
	// opens the extracted folder.
	".log": true, ".cfg": true, ".conf": true, ".toml": true, ".env": true,
	".gradle": true, ".sbt": true, ".lock": true, ".mod": true, ".sum": true,
	".gitignore": true, ".gitattributes": true, ".gitmodules": true, ".editorconfig": true,
	".dockerignore": true, ".npmignore": true, ".npmrc": true, ".nvmrc": true,
}

// inspectUnknownMember judges a passive-text member the catalog has no format
// for. Markup (an SAP .iflw, an .xsd, a .wsdl) goes through the XML inspector a
// standalone .xml upload meets — entities, XInclude and active elements refused
// — within its retained-parser ceiling; everything else through the streaming
// text one, which refuses binaries, executable heads and script tokens.
func (z *zipInspection) inspectUnknownMember(ctx context.Context, f *zip.File, p Profiles) error {
	if f.UncompressedSize64 <= uint64(MaxTextBytes) {
		b, err := z.readEntry(ctx, f)
		if err != nil {
			return err
		}
		if markup := bytes.TrimLeft(bytes.TrimPrefix(b, []byte("\xef\xbb\xbf")), " \t\r\n"); bytes.HasPrefix(markup, []byte("<")) {
			result, err := Inspect(ctx, bytes.NewReader(b), int64(len(b)), "member.xml", "", p)
			if err != nil {
				return err
			}
			if result.Decision != Allow {
				return fmt.Errorf("%w: archive member %s %s (%s)", errOpaque, partLabel(f.Name), result.Code, result.Detail)
			}
			return nil
		}
	}
	return z.inspectZIPStreamEntry(ctx, f, plainTextFormat())
}

func plainTextFormat() Format {
	f, _ := byName("member.txt")
	return f
}

// validUnicodePath accepts an Info-ZIP Unicode Path field (version 1, CRC-32 of
// the header name, UTF-8 name) only when it describes the header name: its CRC
// matches, the alternate name is itself a safe member name, and it keeps the
// header name's extension, so the name an extractor writes is classified as
// the inspected one was.
func validUnicodePath(b []byte, headerName string) bool {
	if len(b) < 6 || b[0] != 1 || binary.LittleEndian.Uint32(b[1:5]) != crc32.ChecksumIEEE([]byte(headerName)) {
		return false
	}
	alternate := string(b[5:])
	return safeEntryName(alternate) && strings.EqualFold(path.Ext(alternate), path.Ext(headerName)) &&
		strings.HasSuffix(alternate, "/") == strings.HasSuffix(headerName, "/")
}

func inspectArchiveLeaf(ctx context.Context, name string, b []byte, p Profiles) error {
	entryFormat, ok := byName(name)
	if !ok || containerStrategy(entryFormat.Strategy) {
		return fmt.Errorf("%w: archive member %s", errOpaque, partLabel(name))
	}
	result, err := Inspect(ctx, bytes.NewReader(b), int64(len(b)), name, "", p)
	if err != nil {
		return err
	}
	if result.Decision != Allow {
		return fmt.Errorf("%w: archive member %s %s (%s)", errOpaque, partLabel(name), result.Code, result.Detail)
	}
	return nil
}

func inspectOfficePart(ctx context.Context, name string, b []byte, formatID FormatID, exists func(string) bool, allow func(xml.StartElement) bool) error {
	lower := strings.ToLower(name)
	if activeOfficePath(lower) {
		return fmt.Errorf("%w: office part %s", errActive, partLabel(name))
	}
	// ODF packages carry an RDF/XML metadata manifest (manifest.rdf).
	if strings.HasSuffix(lower, ".vml") {
		return inspectCommentVML(ctx, name, b, formatID, exists)
	}
	if strings.HasSuffix(lower, ".xml") || strings.HasSuffix(lower, ".rels") || strings.HasSuffix(lower, ".rdf") {
		return inspectOfficeXML(ctx, name, b, formatID, exists, allow)
	}
	if lower == "mimetype" {
		return nil
	}
	if f, ok := byName(name); ok && f.Family == Image {
		return inspectSignature(ctx, bytes.NewReader(b), int64(len(b)), b[:min(512, len(b))], f)
	}
	if strings.HasSuffix(lower, ".svg") && strings.Contains("/"+lower, "/media/") {
		return inspectOfficeSVG(ctx, name, b, exists)
	}
	if inertOfficePart(lower) {
		return nil
	}
	return fmt.Errorf("%w: office part %s", errOpaque, partLabel(name))
}

// Parts Office writes on its own that no viewer executes or fetches: printer
// settings, embedded fonts and vector or legacy raster pictures. This lexical
// check cannot read them; like every upload they still go through the malware
// scan, and previews render them only inside the isolated converter.
func inertOfficePart(lower string) bool {
	full := "/" + lower
	switch ext := path.Ext(lower); ext {
	case ".dat":
		// Parts Office discarded but kept in the package ([trash]/0001.dat);
		// nothing references them.
		return strings.HasPrefix(lower, "[trash]/")
	case ".bin":
		return strings.Contains(full, "/printersettings/")
	case ".odttf", ".fntdata", ".ttf", ".otf":
		return strings.Contains(full, "/fonts/")
	case ".emf", ".wmf", ".tif", ".tiff", ".bmp", ".wdp", ".jxr":
		return true
	}
	return false
}

// CSS url() in a style element or attribute may only name a same-document
// fragment (#gradient); anything else would be fetched while rendering.
var externalCSSURL = regexp.MustCompile(`url\(\s*(?:['"]\s*)?(?:[^#'"\s]|$)`)

// Office inserts icons as SVG pictures. They are admitted only as passive
// drawings: no DTD, scripts, event handlers, foreign HTML or external references.
func inspectOfficeSVG(ctx context.Context, name string, b []byte, exists func(string) bool) error {
	lower := bytes.ToLower(b)
	if !utf8.Valid(b) || containsToken(lower, [][]byte{[]byte("<!doctype"), []byte("<!entity"), []byte("<script")}) {
		return errActive
	}
	if err := documentguard.Inspect(ctx, b, name, exists); err != nil {
		return errActive
	}
	// Values are checked after XML decoding. Stylesheets are refused outright;
	// presentation attributes may only use url() for a same-document #fragment,
	// and no value may carry a CSS escape.
	// documentguard.Inspect above already bounded and validated the structure;
	// validateXML is not used because it refuses the svg element itself.
	d := xml.NewDecoder(contextReader{ctx, bytes.NewReader(b)})
	for {
		token, err := d.Token()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return errActive
		}
		e, ok := token.(xml.StartElement)
		if !ok {
			continue
		}
		if strings.EqualFold(e.Name.Local, "style") {
			return errActive
		}
		for _, a := range e.Attr {
			v := strings.ToLower(a.Value)
			if strings.EqualFold(a.Name.Local, "style") || strings.Contains(v, "\\") || strings.Contains(v, "@import") || externalCSSURL.MatchString(v) {
				return errActive
			}
		}
	}
}

func activeOfficePath(name string) bool {
	for _, part := range []string{"/embeddings/", "/activex/", "/externallinks/", "/vbaproject", "/scripts/", "/basic/", "/connections", "/querytables/"} {
		if strings.Contains("/"+name, part) {
			return true
		}
	}
	return strings.HasPrefix(name, "object ")
}

func invalidEntryPrefix(name string) bool {
	return strings.ContainsAny(name, "\\:%") || strings.HasPrefix(name, "/")
}

func matchingLocalHeader(f *zip.File, h, name []byte) bool {
	return string(name) == f.Name && binary.LittleEndian.Uint16(h[6:8]) == f.Flags && binary.LittleEndian.Uint16(h[8:10]) == f.Method
}

func matchingLocalSizes(f *zip.File, h []byte) bool {
	return binary.LittleEndian.Uint32(h[14:18]) == f.CRC32 && uint64(binary.LittleEndian.Uint32(h[18:22])) == f.CompressedSize64 && uint64(binary.LittleEndian.Uint32(h[22:26])) == f.UncompressedSize64
}

func containerStrategy(s Strategy) bool { return s == ZIP || s == OOXML || s == ODF }

// Admitted general purpose flags: 0x0008 (sizes in a data descriptor), 0x0800
// (UTF-8 names) and, for Deflate only, 0x0002|0x0004, which merely record the
// compression level chosen (Microsoft Office writes them on every part).
// Encryption and every other flag stay refused.
func unsupportedZIPEncoding(f *zip.File) bool {
	allowed := uint16(0x808)
	if f.Method == zip.Deflate {
		allowed |= 0x0006
	}
	return f.Flags&^allowed != 0 || (f.Method != zip.Store && f.Method != zip.Deflate)
}

func matchingLocalGeometry(name string, start, offset, nameLen, extraLen int64) bool {
	return nameLen == int64(len(name)) && extraLen <= 1024 && offset == start+30+nameLen+extraLen
}

func zipEntryBudget(f *zip.File) error {
	return zipEntryBudgetWithLimits(f, limitsForStrategy(ZIP))
}

func zipEntryBudgetWithLimits(f *zip.File, limits containerLimits) error {
	if f.UncompressedSize64 > limits.maxExpandedBytes {
		return errZIPExpandedTooLarge
	}
	if f.CompressedSize64 > limits.maxContainerBytes {
		return errBudget
	}
	if f.UncompressedSize64 > max(1, f.CompressedSize64)*limits.maxExpansionRatio {
		return errZIPCompressionRatio
	}
	if len(f.Extra) > 1024 || len(f.Comment) > MaxNameBytes {
		return errBudget
	}
	return nil
}

func compressedEnd(offset int64, size uint64, directory int64, maxContainerBytes uint64) (int64, error) {
	if size > maxContainerBytes || size > math.MaxInt64 {
		return 0, errBudget
	}
	end := offset + int64(size)
	if end > directory {
		return 0, errStructure
	}
	return end, nil
}

func inspectOfficeXML(ctx context.Context, name string, b []byte, formatID FormatID, exists func(string) bool, allow func(xml.StartElement) bool) error {
	b = blankOfficeProcessingInstructions(b)
	if !passiveText(b) {
		return fmt.Errorf("%w: office xml text in %s", errActive, partLabel(name))
	}
	if err := officeXMLGrammar(ctx, name, b, formatID); err != nil {
		return err
	}
	if err := documentguard.InspectAllowing(ctx, b, name, exists, allow); err != nil {
		return fmt.Errorf("%w: %s: %v", errActive, partLabel(name), err)
	}
	return nil
}

type embeddedPackageKey struct{}

// inspectEmbeddedPackage applies the whole policy to an Office document
// embedded in another (the data workbook behind a chart). One level only: an
// embedded document carrying embeddings of its own is refused.
func inspectEmbeddedPackage(ctx context.Context, name string, b []byte, p Profiles) error {
	if ctx.Value(embeddedPackageKey{}) != nil {
		return fmt.Errorf("%w: embedded package inside an embedded package", errActive)
	}
	r, err := Inspect(context.WithValue(ctx, embeddedPackageKey{}, true), bytes.NewReader(b), int64(len(b)), path.Base(name), "", p)
	if err != nil {
		return err
	}
	if r.Decision != Allow {
		return fmt.Errorf("%w: embedded package %s %s (%s)", errActive, partLabel(name), r.Code, r.Detail)
	}
	return nil
}

// VML is admitted only as Excel's cell-comment drawing: every client data
// block must be a Note, and nothing may name a source to fetch (src, href,
// image data, CSS url/behavior/expression) or carry control formulas
// (FmlaMacro, FmlaLink ...), which could run macros or pull other files.
func inspectCommentVML(ctx context.Context, name string, b []byte, formatID FormatID, exists func(string) bool) error {
	if err := inspectOfficeXML(ctx, name, b, formatID, exists, nil); err != nil {
		return err
	}
	d := xml.NewDecoder(contextReader{ctx, bytes.NewReader(b)})
	for {
		token, err := d.Token()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return errStructure
		}
		e, ok := token.(xml.StartElement)
		if !ok {
			continue
		}
		local := strings.ToLower(e.Name.Local)
		if local == "imagedata" || strings.HasPrefix(local, "fmla") {
			return fmt.Errorf("%w: vml element %s", errActive, logToken(local))
		}
		if local == "clientdata" && attr(e, "ObjectType") != "Note" {
			return fmt.Errorf("%w: vml control %s", errActive, logToken(attr(e, "ObjectType")))
		}
		for _, a := range e.Attr {
			n, v := strings.ToLower(a.Name.Local), strings.ToLower(a.Value)
			if n == "src" || n == "href" || strings.Contains(v, "url(") || strings.Contains(v, "behavior") || strings.Contains(v, "expression") || strings.Contains(v, "\\\\") || strings.Contains(v, "://") {
				return fmt.Errorf("%w: vml attribute %s", errActive, logToken(n))
			}
		}
	}
}

// Office and SharePoint write processing instructions of their own before the
// root element (<?mso-contentType?>, <?mso-application?>); viewers do not act
// on them. Inside package parts only, those are blanked out before the XML
// checks. Any other instruction, or one after the root starts, is still refused.
func blankOfficeProcessingInstructions(b []byte) []byte {
	d := xml.NewDecoder(bytes.NewReader(b))
	var out []byte
	for {
		start := d.InputOffset()
		token, err := d.RawToken()
		if err != nil {
			return b
		}
		switch t := token.(type) {
		case xml.StartElement:
			if out == nil {
				return b
			}
			return out
		case xml.ProcInst:
			if strings.HasPrefix(t.Target, "mso-") {
				if out == nil {
					out = bytes.Clone(b)
				}
				for i := start; i < d.InputOffset(); i++ {
					out[i] = ' '
				}
			}
		}
	}
}

// partLabel describes a package part for logs as its top folders and
// extension, sanitized and bounded: "word/media/*.emf".
func partLabel(name string) string {
	parts := strings.Split(path.Dir(name), "/")
	if len(parts) > 2 {
		parts = parts[:2]
	}
	for i := range parts {
		parts[i] = logToken(parts[i])
	}
	return strings.Join(parts, "/") + "/*" + logToken(path.Ext(name))
}

// logToken keeps a short [a-z0-9._-[]] token from document-controlled text.
func logToken(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if b.Len() >= 24 {
			break
		}
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || strings.ContainsRune("._-[]", r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func officeXMLGrammar(ctx context.Context, name string, b []byte, formatID FormatID) error {
	lower := strings.ToLower(name)
	if strings.HasPrefix(lower, "xl/worksheets/") && strings.HasSuffix(lower, ".xml") {
		return validateWorksheet(ctx, b)
	}
	if formatID == IDXLSX {
		return validateSpreadsheetXML(ctx, b, nil)
	}
	return validateXML(ctx, b, nil)
}

// clickOnlyLinks refuses a reference to an external hyperlink relationship from
// anything but a click-only hyperlink element: reused as a picture, frame or
// template source, the same Id would make the viewer fetch the URL on open.
func clickOnlyLinks(ctx context.Context, b []byte, ids map[string]bool) error {
	if len(ids) == 0 {
		return nil
	}
	return validateXML(ctx, b, func(e xml.StartElement, _ int) error {
		if clickOnlyElements[e.Name] {
			return nil
		}
		// Any attribute carrying the Id counts as a reference, whatever its
		// namespace (r:id, r:link, VML o:relid ...).
		for _, a := range e.Attr {
			if ids[a.Value] {
				return fmt.Errorf("%w: hyperlink id reused", errActive)
			}
		}
		return nil
	})
}

var clickOnlyElements = map[xml.Name]bool{
	{Space: "http://schemas.openxmlformats.org/wordprocessingml/2006/main", Local: "hyperlink"}: true,
	{Space: "http://purl.oclc.org/ooxml/wordprocessingml/main", Local: "hyperlink"}:             true,
	{Space: "http://schemas.openxmlformats.org/spreadsheetml/2006/main", Local: "hyperlink"}:    true,
	{Space: "http://purl.oclc.org/ooxml/spreadsheetml/main", Local: "hyperlink"}:                true,
	{Space: "http://schemas.openxmlformats.org/drawingml/2006/main", Local: "hlinkClick"}:       true,
	{Space: "http://purl.oclc.org/ooxml/drawingml/main", Local: "hlinkClick"}:                   true,
}
