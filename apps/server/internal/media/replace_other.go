//go:build !darwin && !linux && !windows

package media

import "fmt"

func renameNoReplaceAt(dirFD int, oldBase, newBase string) error {
	return fmt.Errorf("%w on %s", errAtomicNoReplaceUnsupported, "this platform")
}
