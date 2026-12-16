//go:build !windows

package media

import (
	"os"
	"testing"
)

func TestSyncDirectoryHandlePropagatesErrors(t *testing.T) {
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.Close(); err != nil {
		t.Fatal(err)
	}
	if err := syncDirectoryHandle(dir); err == nil {
		t.Fatal("directory sync error was ignored")
	}
}
