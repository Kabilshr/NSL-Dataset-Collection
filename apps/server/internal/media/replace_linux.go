//go:build linux

package media

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

func renameNoReplaceAt(dirFD int, oldBase, newBase string) error {
	err := unix.Renameat2(dirFD, oldBase, dirFD, newBase, unix.RENAME_NOREPLACE)
	if err == nil {
		return nil
	}
	if errors.Is(err, os.ErrExist) {
		return err
	}
	if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.EOPNOTSUPP) ||
		errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.ENOSYS) {
		return fmt.Errorf("%w: %v", errAtomicNoReplaceUnsupported, err)
	}
	return err
}
