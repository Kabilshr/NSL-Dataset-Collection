package media

import (
	"bytes"
	"errors"
	"fmt"
	"os"
)

var webMEBMLMagic = []byte{0x1a, 0x45, 0xdf, 0xa3}

// maxWebMHeaderBytes bounds both EBML header validation and the detector's
// carry window. Standard EBML/WebM headers are tens of bytes; this leaves room
// for Void/CRC elements while keeping streaming memory bounded.
const maxWebMHeaderBytes = 4096

// webMEBMLScanner rejects a second complete EBML/WebM document in a raw
// concatenated stream. It ignores the initial document header at byte 0 and
// carries enough bytes across Write calls to see headers split between chunks.
type webMEBMLScanner struct {
	offset  int64
	buf     []byte
	scratch []byte
}

func (s *webMEBMLScanner) Write(p []byte) (int, error) {
	data := p
	if len(s.buf) > 0 {
		need := len(s.buf) + len(p)
		if cap(s.scratch) < need {
			s.scratch = make([]byte, need)
		} else {
			s.scratch = s.scratch[:need]
		}
		copy(s.scratch, s.buf)
		copy(s.scratch[len(s.buf):], p)
		data = s.scratch
	}
	base := s.offset
	for search := 0; search+len(webMEBMLMagic) <= len(data); {
		rel := bytes.Index(data[search:], webMEBMLMagic)
		if rel < 0 {
			break
		}
		idx := search + rel
		abs := base + int64(idx)
		if abs == 0 {
			// The first document's EBML header is expected at the start.
			search = idx + 1
			continue
		}
		valid, _ := validWebMHeader(data[idx:])
		if valid {
			return 0, fmt.Errorf(
				"multiple WebM documents detected at byte offset %d; refusing to concatenate independent recorder segments",
				abs,
			)
		}
		// Continue scanning even for an incomplete candidate: the bounded tail
		// below retains it for the next Write, while a later complete header in
		// this Write must not be masked by the incomplete candidate.
		search = idx + 1
	}

	tail := data
	if len(tail) > maxWebMHeaderBytes {
		cut := len(tail) - maxWebMHeaderBytes
		s.offset = base + int64(cut)
		tail = tail[cut:]
	} else {
		s.offset = base
	}
	if cap(s.buf) < len(tail) {
		s.buf = make([]byte, len(tail))
	} else {
		s.buf = s.buf[:len(tail)]
	}
	copy(s.buf, tail)
	return len(p), nil
}

// validWebMHeader reports whether data starts with a structurally valid EBML
// header whose DocType is webm or matroska. For headers declaring more than
// maxWebMHeaderBytes, only a bounded prefix is inspected; a valid WebM DocType
// within that prefix is sufficient, while no DocType by the prefix bound is
// treated as not a usable header (the duration guard remains the fallback).
// incomplete means more bytes are needed before a bounded decision is possible.
func validWebMHeader(data []byte) (valid bool, incomplete bool) {
	if len(data) < len(webMEBMLMagic) {
		return false, true
	}
	if !bytes.Equal(data[:len(webMEBMLMagic)], webMEBMLMagic) {
		return false, false
	}
	size, width, unknown, ok, needMore := parseEBMLVint(data[len(webMEBMLMagic):], false)
	if needMore {
		return false, true
	}
	if !ok || unknown || width < 1 || width > 8 {
		return false, false
	}
	overhead := len(webMEBMLMagic) + width
	oversized := size > uint64(maxWebMHeaderBytes-overhead)
	limit := maxWebMHeaderBytes
	if !oversized {
		limit = overhead + int(size)
	}
	waitMore := len(data) < limit
	if waitMore {
		limit = len(data)
	}
	window := data
	if len(window) > limit {
		window = window[:limit]
	}

	pos := overhead
	for pos < len(window) {
		id, idWidth, _, idOK, idMore := parseEBMLVint(window[pos:], true)
		if !idOK || idMore || idWidth > 4 {
			return false, waitMore && idMore
		}
		pos += idWidth
		elemSize, sizeWidth, elemUnknown, sizeOK, sizeMore := parseEBMLVint(window[pos:], false)
		if !sizeOK || sizeMore || elemUnknown || sizeWidth < 1 || sizeWidth > 8 {
			return false, waitMore && sizeMore
		}
		pos += sizeWidth
		if elemSize > uint64(len(window)-pos) {
			return false, waitMore
		}
		end := pos + int(elemSize)
		if id == 0x4282 { // DocType
			value := string(window[pos:end])
			if value == "webm" || value == "matroska" {
				// Once DocType is complete, a later truncated/absent trailing
				// header child must not hide an independent document.
				return true, false
			}
			return false, false
		}
		pos = end
	}
	if waitMore {
		return false, true
	}
	return false, false
}

// parseEBMLVint decodes one EBML variable-width integer. keepMarker retains the
// VINT marker bit (required for element IDs). When keepMarker is false, allOnes
// reports an unknown-size VINT.
func parseEBMLVint(data []byte, keepMarker bool) (value uint64, width int, allOnes bool, ok bool, incomplete bool) {
	if len(data) == 0 {
		return 0, 0, false, false, true
	}
	first := data[0]
	if first == 0 {
		return 0, 0, false, false, false
	}
	mask := byte(0x80)
	width = 1
	for width <= 8 && first&mask == 0 {
		mask >>= 1
		width++
	}
	if width > 8 {
		return 0, width, false, false, false
	}
	if len(data) < width {
		return 0, width, false, false, true
	}
	if keepMarker {
		value = uint64(first)
	} else {
		value = uint64(first & (mask - 1))
	}
	for i := 1; i < width; i++ {
		value = (value << 8) | uint64(data[i])
	}
	if !keepMarker {
		if width == 8 {
			allOnes = value == (uint64(1)<<56)-1
		} else {
			allOnes = value == (uint64(1)<<(7*width))-1
		}
	}
	return value, width, allOnes, true, false
}

// publishNoReplace prefers a native atomic no-replace rename (which also moves
// the temporary file away), then falls back to atomic hard-link publication for
// filesystems/platforms where no-replace rename is unsupported. Every step is
// fail-closed; there is no overwriting rename fallback.
func publishNoReplace(outLabel string, renameFn, linkFn, removeTmpFn func() error) error {
	renameErr := renameFn()
	if renameErr == nil {
		return nil
	}
	if errors.Is(renameErr, os.ErrExist) {
		return fmt.Errorf("source already exists; refusing to overwrite %s", outLabel)
	}
	if !errors.Is(renameErr, errAtomicNoReplaceUnsupported) {
		return fmt.Errorf("cannot atomically publish source without overwriting %s: %w", outLabel, renameErr)
	}
	if linkErr := linkFn(); linkErr != nil {
		if errors.Is(linkErr, os.ErrExist) {
			return fmt.Errorf("source already exists; refusing to overwrite %s", outLabel)
		}
		return fmt.Errorf(
			"cannot atomically publish source without overwriting %s (native no-replace rename unavailable: %v; hard link failed: %w)",
			outLabel, renameErr, linkErr,
		)
	}
	if removeErr := removeTmpFn(); removeErr != nil {
		return fmt.Errorf("%w: temporary file cleanup failed for %s: %v", ErrSourcePublished, outLabel, removeErr)
	}
	return nil
}
