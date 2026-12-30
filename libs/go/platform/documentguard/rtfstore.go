package documentguard

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
)

// Word keeps the custom XML of a document in the "datastore" of its RTF: a
// compound file wrapped as an object of its own XML reader, in hexadecimal. It
// is the only object a document may carry there. A reader may trust either the
// class named by the wrapper or the one stored in the file, so both are checked.
const (
	// The wrapper names the class and leaves the topic, the item and the size of
	// the file; the header of a compound file has 512 bytes.
	rtfStoreWrapper = 12 + 24 + 12
	rtfStoreHeader  = rtfStoreWrapper + 512
	// maxRTFStoreRoot bounds how far into the store its root entry may be.
	maxRTFStoreRoot = 1 << 20

	cfbEntrySize  = 128
	cfbEntryType  = 66
	cfbEntryClass = 80
	cfbRootEntry  = 5
)

var (
	rtfStoreReaders = map[string][16]byte{
		"5": {0xec, 0x69, 0xd9, 0x88, 0x8b, 0x8b, 0x3d, 0x4c, 0x85, 0x9e, 0xaf, 0x6c, 0xd1, 0x58, 0xbe, 0x0f},
		"6": {0x0c, 0x6a, 0xd9, 0x88, 0x92, 0xf1, 0xd4, 0x11, 0xa6, 0x5f, 0x00, 0x40, 0x96, 0x32, 0x51, 0xe5},
	}
	cfbSignature = []byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}
)

// rtfStoreNeeds returns how many hexadecimal digits of a store decide about it:
// up to its header first, and then up to the root entry the header points to.
func rtfStoreNeeds(digits string) (int, error) {
	if len(digits) < 2*rtfStoreHeader {
		return 2 * rtfStoreHeader, nil
	}
	data, err := hex.DecodeString(digits[:2*rtfStoreHeader])
	if err != nil {
		return 0, unsafe("rtf object")
	}
	root := rtfStoreRoot(data)
	if root < rtfStoreHeader || root > maxRTFStoreRoot {
		return 0, unsafe("rtf object")
	}
	return 2 * (root + cfbEntrySize), nil
}

// rtfStoreRoot is where the root entry of the compound file starts.
func rtfStoreRoot(data []byte) int {
	header := data[rtfStoreWrapper:]
	shift := binary.LittleEndian.Uint16(header[30:])
	if !bytes.HasPrefix(header, cfbSignature) || shift != 9 && shift != 12 {
		return 0
	}
	sector := binary.LittleEndian.Uint32(header[48:])
	if sector > maxRTFStoreRoot {
		return 0
	}
	return rtfStoreWrapper + (int(sector)+1)<<shift
}

// checkRTFStore reads the digits asked for by rtfStoreNeeds.
func checkRTFStore(digits string) error {
	data, err := hex.DecodeString(digits)
	if err != nil || len(data) < rtfStoreHeader+cfbEntrySize {
		return unsafe("rtf object")
	}
	root := data[len(data)-cfbEntrySize:]
	class := [16]byte(root[cfbEntryClass:])
	for version, reader := range rtfStoreReaders {
		wrapper := "\x01\x05\x00\x00\x02\x00\x00\x00\x18\x00\x00\x00Msxml2.SAXXMLReader." + version + ".0\x00" +
			"\x00\x00\x00\x00\x00\x00\x00\x00"
		if bytes.HasPrefix(data, []byte(wrapper)) && root[cfbEntryType] == cfbRootEntry && (class == reader || class == [16]byte{}) {
			return nil
		}
	}
	return unsafe("rtf object")
}
