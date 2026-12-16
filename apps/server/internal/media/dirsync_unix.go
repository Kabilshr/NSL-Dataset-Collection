//go:build !windows

package media

import (
	"errors"
	"os"
)

func syncDirectoryHandle(dir *os.File) error {
	if dir == nil {
		return errors.New("source directory handle missing")
	}
	return dir.Sync()
}
