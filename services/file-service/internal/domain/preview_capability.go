package domain

import "github.com/nicrepository/nchat/services/file-service/internal/filepolicy"

// PreviewCapability classifies what level of inline/viewer rendering an
// attachment supports, derived authoritatively from server-verified content
// classification rather than a client-supplied filename or extension.
type PreviewCapability string

const (
	// PreviewCapabilityFull indicates the format has a dedicated renderer and
	// fits within the server's preview budget.
	PreviewCapabilityFull PreviewCapability = "FULL_PREVIEW"
	// PreviewCapabilityMetadata indicates a recognized, allowed format without
	// a dedicated renderer (or exceeding the preview render size budget), which
	// renders safely with metadata and authorized download.
	PreviewCapabilityMetadata PreviewCapability = "METADATA_PREVIEW"
	// PreviewCapabilityNone indicates an unrecognized, active, restricted, or
	// invalid format that must fall back safely without rendering.
	PreviewCapabilityNone PreviewCapability = "NO_PREVIEW"
)

// Valid reports whether c is one of the closed taxonomy levels.
func (c PreviewCapability) Valid() bool {
	switch c {
	case PreviewCapabilityFull, PreviewCapabilityMetadata, PreviewCapabilityNone:
		return true
	default:
		return false
	}
}

// PreviewCapabilityInput holds the server-verified facts used to classify an
// attachment's preview capability. Filename and extension are deliberately
// omitted so classification cannot fall back to untrusted extension guessing.
type PreviewCapabilityInput struct {
	DetectedMIME  string
	FormatID      filepolicy.FormatID
	PolicyVersion int
	Size          int64
}

// ClassifyPreviewCapability determines the authoritative preview capability
// from the persisted policy classification and detected MIME type.
func ClassifyPreviewCapability(in PreviewCapabilityInput) PreviewCapability {
	if in.Size <= 0 {
		return PreviewCapabilityNone
	}
	mime := NormalizeDetectedMIME(in.DetectedMIME)
	if in.PolicyVersion == 0 {
		return classifyLegacyPreviewCapability(mime, in.Size)
	}
	if in.PolicyVersion < 1 || in.PolicyVersion > filepolicy.Version {
		return PreviewCapabilityNone
	}
	format, ok := filepolicy.LookupClassified(mime, in.FormatID, in.PolicyVersion)
	if !ok {
		return PreviewCapabilityNone
	}
	if format.Preview && in.Size <= MaxPreviewSourceBytes {
		return PreviewCapabilityFull
	}
	return PreviewCapabilityMetadata
}

func classifyLegacyPreviewCapability(mime string, size int64) PreviewCapability {
	if PreviewSupported(mime) {
		if size <= MaxPreviewSourceBytes {
			return PreviewCapabilityFull
		}
		return PreviewCapabilityMetadata
	}
	if _, ok := filepolicy.LookupCanonicalMIME(mime); ok {
		return PreviewCapabilityMetadata
	}
	return PreviewCapabilityNone
}
