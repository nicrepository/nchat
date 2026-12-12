package filepolicy

import (
	"bytes"
	"context"
	"errors"
	"io"
)

// Keep enough bytes for the longest escaped restricted name and one byte after it.
type pdfName struct {
	encoded [3 * (len("EmbeddedFile") + 1)]byte
	length  int
}

func inspectPDFNames(ctx context.Context, source io.Reader) error {
	r := contextReader{ctx, source}
	buffer := make([]byte, 64<<10)
	name := pdfName{length: -1}
	for {
		n, err := r.Read(buffer)
		if name.scan(buffer[:n]) {
			return errActive
		}
		if errors.Is(err, io.EOF) {
			if name.blocked() {
				return errActive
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
		name.length = -1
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

func (name *pdfName) blocked() bool {
	if name.length <= 0 {
		return false
	}
	encoded := name.encoded[:name.length]
	if bytes.IndexByte(encoded, '#') < 0 {
		return restrictedPDFName(encoded)
	}
	var decoded [len("EmbeddedFile")]byte
	n := 0
	for len(encoded) > 0 {
		ch, width, valid := decodePDFNameByte(encoded)
		if !valid && restrictedPDFName(decoded[:n]) {
			return true
		}
		if ch == 0 || n == len(decoded) {
			return false
		}
		decoded[n] = ch
		encoded = encoded[width:]
		n++
	}
	return restrictedPDFName(decoded[:n])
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
	// OpenAction (initial page and zoom) and Encrypt (edit/print permissions)
	// are written by ordinary PDF tools. What an open action could run is
	// refused by name on its own: JavaScript, JS, Launch.
	case "JavaScript", "JS", "Launch", "EmbeddedFile", "AA", "RichMedia", "XFA":
		return true
	}
	return false
}
