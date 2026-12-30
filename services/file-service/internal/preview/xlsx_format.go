package preview

import (
	"archive/zip"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// A spreadsheet stores a number and, apart from it, how to show it: 45658 is a
// date, 0.125 is 12,5%. Showing the stored number would be showing the wrong
// value, so the common number formats are applied here, written the way the
// product writes them (Portuguese). What this file does not know falls back to the
// plain number, never to a guess.

type formatKind uint8

const (
	formatGeneral formatKind = iota
	formatNumber
	formatDate
	// formatElapsed is a duration such as [h]:mm, which may exceed a day.
	formatElapsed
)

// cellFormat is one number format, reduced to what the preview can show.
type cellFormat struct {
	kind formatKind

	// Numbers.
	prefix, suffix string
	// minimum of digits on each side of the comma, and the most after it.
	integers, minDecimals, decimals int
	grouped                         bool
	percent                         bool

	// Dates.
	day, month, year, clock, seconds bool
}

type xlsxStyles struct {
	Formats []struct {
		ID   int    `xml:"numFmtId,attr"`
		Code string `xml:"formatCode,attr"`
	} `xml:"numFmts>numFmt"`
	Cells []struct {
		FormatID int `xml:"numFmtId,attr"`
	} `xml:"cellXfs>xf"`
}

// builtinFormats are the formats a workbook refers to by number alone.
var builtinFormats = map[int]string{
	1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%",
	14: "dd/mm/yyyy", 15: "dd/mm/yyyy", 16: "dd/mm", 17: "mm/yyyy",
	18: "hh:mm", 19: "hh:mm:ss", 20: "hh:mm", 21: "hh:mm:ss", 22: "dd/mm/yyyy hh:mm",
	37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00",
	45: "[mm]:ss", 46: "[h]:mm:ss", 47: "[mm]:ss",
}

// maxCellStyles is past what a spreadsheet application accepts.
const maxCellStyles = 1 << 16

// readXLSXFormats returns the format of each cell style. Styles only decide how a
// value looks: without them, or with ones that cannot be read, every value is
// still shown as stored.
func readXLSXFormats(zr *zip.Reader) []cellFormat {
	var styles xlsxStyles
	if err := readXLSXPart(zr, xlsxStylesEntry, &styles); err != nil || len(styles.Cells) > maxCellStyles {
		return nil
	}
	custom := make(map[int]cellFormat, len(styles.Formats))
	for _, format := range styles.Formats {
		custom[format.ID] = parseCellFormat(format.Code)
	}
	formats := make([]cellFormat, len(styles.Cells))
	for i, cell := range styles.Cells {
		format, ok := custom[cell.FormatID]
		if !ok {
			format = parseCellFormat(builtinFormats[cell.FormatID])
		}
		formats[i] = format
	}
	return formats
}

// formatScanner walks a format code token by token.
type formatScanner struct {
	format cellFormat
	// digits and literals written so far, in the order they were found.
	digits  strings.Builder
	closed  bool // a literal came after the digits
	last    byte // the date letter before this one
	unknown bool
}

// maxFormatCode is the longest format code a spreadsheet application accepts. A
// longer one would be copied into every cell that uses it.
const maxFormatCode = 255

// parseCellFormat reads the first section of a format code: the one for positive
// numbers, which is the only one most formats have.
func parseCellFormat(code string) cellFormat {
	if len(code) > maxFormatCode {
		return cellFormat{}
	}
	var scan formatScanner
	for i := 0; i < len(code) && code[i] != ';' && !scan.unknown; {
		i += scan.token(code[i:])
	}
	return scan.finish()
}

// token consumes one token of rest and reports its length.
func (s *formatScanner) token(rest string) int {
	switch c := rest[0]; c {
	case '"':
		return s.quoted(rest)
	case '[':
		return s.bracketed(rest)
	case '\\', '_', '*':
		return s.escaped(rest)
	case '0', '#', '.', ',':
		s.digit(c)
	case '%':
		s.format.percent = true
		s.literal("%")
	case 'y', 'Y', 'd', 'D', 'm', 'M', 'h', 'H', 's', 'S':
		return s.dated(rest)
	case '-', '(', ')', ' ', '$', ':', '/':
		s.literal(string(c))
	default:
		return s.other(rest)
	}
	return 1
}

func (s *formatScanner) quoted(rest string) int {
	end := strings.IndexByte(rest[1:], '"')
	if end < 0 {
		s.unknown = true
		return len(rest)
	}
	s.literal(rest[1 : end+1])
	return end + 2
}

// bracketed reads [$R$-416] as a currency and [h] as a duration. Colours and
// conditions do not change what is shown.
func (s *formatScanner) bracketed(rest string) int {
	end := strings.IndexByte(rest, ']')
	if end < 0 {
		s.unknown = true
		return len(rest)
	}
	content := strings.ToLower(rest[1:end])
	switch {
	case strings.HasPrefix(content, "$"):
		symbol, _, _ := strings.Cut(rest[2:end], "-")
		s.literal(symbol)
	case content != "" && strings.Trim(content, "hms") == "":
		s.format.kind = formatElapsed
		s.format.seconds = s.format.seconds || strings.HasPrefix(content, "s")
		s.last = content[0]
	}
	return end + 1
}

// escaped is one literal character (\x), the width of one (_x) or a filler (*x).
func (s *formatScanner) escaped(rest string) int {
	_, size := utf8.DecodeRuneInString(rest[1:])
	if rest[0] == '\\' {
		s.literal(rest[1 : 1+size])
	}
	return 1 + size
}

func (s *formatScanner) digit(c byte) {
	if s.closed {
		// Digits split by text, as in a phone number.
		s.unknown = true
		return
	}
	s.digits.WriteByte(c)
}

func (s *formatScanner) literal(text string) {
	if s.format.kind != formatGeneral {
		return
	}
	if s.digits.Len() == 0 {
		s.format.prefix += text
		return
	}
	s.closed = true
	s.format.suffix += text
}

// dated reads a run of one date letter. "m" is minutes next to hours or seconds,
// and the month anywhere else.
func (s *formatScanner) dated(rest string) int {
	letter := rest[0] | 0x20
	size := len(rest) - len(strings.TrimLeft(rest, string([]byte{letter, letter &^ 0x20})))
	if s.format.kind != formatElapsed {
		s.format.kind = formatDate
	}
	switch letter {
	case 'y':
		s.format.year = true
	case 'd':
		s.format.day = true
	case 'h':
		s.format.clock = true
	case 's':
		s.format.clock, s.format.seconds = true, true
	default:
		next := strings.ToLower(strings.TrimLeft(rest[size:], ":."))
		if minutes := s.last == 'h' || strings.HasPrefix(next, "s"); minutes {
			s.format.clock = true
		} else {
			s.format.month = true
		}
	}
	s.last = letter
	return size
}

// other accepts the AM/PM marks, which a 24-hour clock does not need.
func (s *formatScanner) other(rest string) int {
	for _, mark := range []string{"AM/PM", "A/P"} {
		if len(rest) >= len(mark) && strings.EqualFold(rest[:len(mark)], mark) {
			return len(mark)
		}
	}
	s.unknown = true
	return len(rest)
}

func (s *formatScanner) finish() cellFormat {
	digits := s.digits.String()
	switch {
	case s.unknown:
		return cellFormat{}
	case s.format.kind != formatGeneral:
		return s.format
	case digits == "", strings.HasSuffix(digits, ","), strings.Count(digits, ".") > 1:
		return cellFormat{}
	}
	integers, decimals, _ := strings.Cut(digits, ".")
	s.format.kind = formatNumber
	s.format.integers = strings.Count(integers, "0")
	s.format.decimals = len(decimals)
	s.format.minDecimals = strings.Count(decimals, "0")
	s.format.grouped = strings.Contains(integers, ",")
	return s.format
}

// show writes a stored number the way its format asks. Anything that is not a
// number is shown as it is.
func (f cellFormat) show(stored string, date1904 bool) string {
	value, err := strconv.ParseFloat(strings.TrimSpace(stored), 64)
	if err != nil || math.IsInf(value, 0) || math.IsNaN(value) {
		return stored
	}
	switch f.kind {
	case formatNumber:
		return f.number(value)
	case formatDate:
		return f.date(value, stored, date1904)
	case formatElapsed:
		return f.elapsed(value, stored)
	default:
		return plainNumber(value)
	}
}

// plainNumber drops the noise of binary fractions (0.30000000000000004) and
// keeps the 15 digits a spreadsheet is exact to.
func plainNumber(value float64) string {
	rounded, err := strconv.ParseFloat(strconv.FormatFloat(value, 'g', 15, 64), 64)
	if err != nil {
		rounded = value
	}
	verb := byte('f')
	if size := math.Abs(rounded); size != 0 && (size < 1e-9 || size >= 1e15) {
		verb = 'E'
	}
	return strings.Replace(strconv.FormatFloat(rounded, verb, -1, 64), ".", ",", 1)
}

// maxDecimals and maxIntegers bound a number written out in full. Past them the
// digits would be the noise of a binary fraction.
const (
	maxDecimals = 10
	maxIntegers = 30
)

func (f cellFormat) number(value float64) string {
	if f.percent {
		value *= 100
	}
	if math.Abs(value) >= 1e15 || f.decimals > maxDecimals || f.integers > maxIntegers {
		return plainNumber(value)
	}
	// One step up, so 1.005 and 2.5, stored a hair below or exactly on the half,
	// round the way they read.
	digits := strconv.FormatFloat(math.Nextafter(math.Abs(value), math.Inf(1)), 'f', f.decimals, 64)
	sign := ""
	if value < 0 && strings.Trim(digits, "0.") != "" {
		sign = "-"
	}
	return sign + f.prefix + f.punctuate(digits) + f.suffix
}

// punctuate writes plain digits with the zeros, thousands and comma of the format.
func (f cellFormat) punctuate(digits string) string {
	whole, fraction, _ := strings.Cut(digits, ".")
	for len(fraction) > f.minDecimals && strings.HasSuffix(fraction, "0") {
		fraction = fraction[:len(fraction)-1]
	}
	if missing := f.integers - len(whole); missing > 0 {
		whole = strings.Repeat("0", missing) + whole
	}
	if f.grouped {
		whole = groupThousands(whole)
	}
	if fraction != "" {
		whole += "," + fraction
	}
	return whole
}

func groupThousands(whole string) string {
	var grouped strings.Builder
	for i, digit := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			grouped.WriteByte('.')
		}
		grouped.WriteRune(digit)
	}
	return grouped.String()
}

const (
	secondsPerDay = 24 * 60 * 60
	// maxDateSerial is 31/12/9999, the last date a spreadsheet knows.
	maxDateSerial = 2958466
)

// date reads the serial number of days since the workbook's first day.
func (f cellFormat) date(serial float64, stored string, date1904 bool) string {
	if serial < 0 || serial >= maxDateSerial {
		return stored
	}
	epoch := time.Date(1899, time.December, 30, 0, 0, 0, 0, time.UTC)
	switch {
	case date1904:
		epoch = time.Date(1904, time.January, 1, 0, 0, 0, 0, time.UTC)
	case serial < 60:
		// Spreadsheets count a 29/02/1900 that never existed.
		epoch = epoch.AddDate(0, 0, 1)
	}
	days := math.Floor(serial)
	moment := epoch.AddDate(0, 0, int(days)).
		Add(time.Duration(math.Round((serial-days)*secondsPerDay)) * time.Second)
	return moment.Format(f.dateLayout())
}

func (f cellFormat) dateLayout() string {
	var date []string
	if f.day {
		date = append(date, "02")
	}
	if f.month {
		date = append(date, "01")
	}
	if f.year {
		date = append(date, "2006")
	}
	layout := strings.Join(date, "/")
	if !f.clock {
		return layout
	}
	clock := "15:04"
	if f.seconds {
		clock = "15:04:05"
	}
	return strings.TrimSpace(layout + " " + clock)
}

func (f cellFormat) elapsed(value float64, stored string) string {
	if value < 0 || value >= maxDateSerial {
		return stored
	}
	total := int64(math.Round(value * secondsPerDay))
	clock := fmt.Sprintf("%d:%02d", total/3600, total/60%60)
	if f.seconds {
		clock += fmt.Sprintf(":%02d", total%60)
	}
	return clock
}
