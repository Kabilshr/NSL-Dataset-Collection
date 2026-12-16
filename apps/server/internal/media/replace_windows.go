//go:build windows

package media

import "fmt"

// The rooted renameat-equivalent no-replace operation is not implemented for
// Windows handles here. Fail closed to the rooted hard-link fallback instead of
// using a raw path-based MoveFileEx that could escape os.Root after a symlink swap.
func renameNoReplaceAt(dirFD int, oldBase, newBase string) error {
	return fmt.Errorf("%w on windows", errAtomicNoReplaceUnsupported)
}
