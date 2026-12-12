package filepolicy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
)

// Keep enough bytes for the longest escaped restricted name and one byte after it.
type pdfName struct {
	encoded [3 * (len("EmbeddedFile") + 1)]byte
	length  int
	// An /OpenAction was read: the next token must open a destination array
	// (a page and zoom). Any other value, such as an action dictionary or an
	// indirect reference, is refused.
	awaitingDestination bool
}

func inspectPDFNames(ctx context.Context, source io.Reader) error {
	r := contextReader{ctx, source}
	buffer := make([]byte, 64<<10)
	name := pdfName{length: -1}
	for {
		n, err := r.Read(buffer)
		if name.scan(buffer[:n]) {
			return name.refusal()
		}
		if errors.Is(err, io.EOF) {
			if name.blocked() {
				return fmt.Errorf("%w: pdf restricted name", errActive)
			}
			if name.awaitingDestination || name.matches(isOpenAction) {
				return fmt.Errorf("%w: pdf open action value", errActive)
			}
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (name *pdfName) scan(data []byte) bool {
	for len(data) > 0 {
		if name.awaitingDestination {
			if ch := data[0]; !pdfWhitespace(ch) {
				if ch != '[' {
					return true
				}
				name.awaitingDestination = false
			}
			data = data[1:]
			continue
		}
		if name.length < 0 {
			start := bytes.IndexByte(data, '/')
			if start < 0 {
				return false
			}
			name.length = 0
			data = data[start+1:]
			continue
		}
		if name.consume(data[0]) {
			return true
		}
		data = data[1:]
	}
	return false
}

func (name *pdfName) consume(ch byte) bool {
	switch {
	case pdfNameDelimiter(ch):
		if name.blocked() {
			return true
		}
		open := name.matches(isOpenAction)
		name.length = -1
		if open {
			if !pdfWhitespace(ch) {
				return ch != '['
			}
			name.awaitingDestination = true
			return false
		}
		if ch == '/' {
			name.length = 0
		}
	case name.length == len(name.encoded):
		if name.blocked() {
			return true
		}
		name.length = -1
	default:
		name.encoded[name.length] = ch
		name.length++
	}
	return false
}

func pdfNameDelimiter(ch byte) bool {
	switch ch {
	case 0, '\t', '\n', '\f', '\r', ' ', '(', ')', '<', '>', '[', ']', '{', '}', '/', '%', 0x80, 0xff:
		// PDFium also treats 0x80 and 0xff as whitespace.
		return true
	}
	return false
}

func pdfWhitespace(ch byte) bool {
	switch ch {
	case 0, '\t', '\n', '\f', '\r', ' ', 0x80, 0xff:
		return true
	}
	return false
}

func isOpenAction(name []byte) bool { return string(name) == "OpenAction" }

// refusal tells an open action that is not a destination apart from a
// restricted name; scan stops on either.
func (name *pdfName) refusal() error {
	if name.awaitingDestination || name.length < 0 {
		return fmt.Errorf("%w: pdf open action value", errActive)
	}
	return fmt.Errorf("%w: pdf restricted name", errActive)
}

func (name *pdfName) blocked() bool { return name.matches(restrictedPDFName) }

func (name *pdfName) matches(target func([]byte) bool) bool {
	if name.length <= 0 {
		return false
	}
	encoded := name.encoded[:name.length]
	if bytes.IndexByte(encoded, '#') < 0 {
		return target(encoded)
	}
	var decoded [len("EmbeddedFile")]byte
	n := 0
	for len(encoded) > 0 {
		ch, width, valid := decodePDFNameByte(encoded)
		if !valid && target(decoded[:n]) {
			return true
		}
		if ch == 0 || n == len(decoded) {
			return false
		}
		decoded[n] = ch
		encoded = encoded[width:]
		n++
	}
	return target(decoded[:n])
}

func decodePDFNameByte(encoded []byte) (byte, int, bool) {
	if encoded[0] != '#' {
		return encoded[0], 1, true
	}
	if len(encoded) < 3 {
		return 0, 0, false
	}
	high, highOK := pdfHexDigit(encoded[1])
	low, lowOK := pdfHexDigit(encoded[2])
	decoded := high<<4 | low
	return decoded, 3, highOK && lowOK && decoded != 0
}

func pdfHexDigit(ch byte) (byte, bool) {
	switch {
	case ch >= '0' && ch <= '9':
		return ch - '0', true
	case ch >= 'A' && ch <= 'F':
		return ch - 'A' + 10, true
	case ch >= 'a' && ch <= 'f':
		return ch - 'a' + 10, true
	default:
		// PDFium decodes a non-hex digit as zero.
		return 0, false
	}
}

func restrictedPDFName(name []byte) bool {
	switch string(name) {
	// Encrypt (edit/print permissions) is written by ordinary PDF tools and
	// leaves dictionary names readable. OpenAction is checked on its own: only
	// a destination array is admitted (see pdfName.awaitingDestination).
	case "JavaScript", "JS", "Launch", "EmbeddedFile", "AA", "RichMedia", "XFA":
		return true
	}
	return false
}
