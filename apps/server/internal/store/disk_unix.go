//go:build !windows

package store

import (
	"os"
	"syscall"
)

const lowSpaceThreshold int64 = 2 << 30 // 2 GiB

// CheckVolume reports free bytes, low-space flag and writability.
func CheckVolume(root string) (free int64, low bool, writable bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(root, &st); err == nil {
		free = int64(st.Bavail) * int64(st.Bsize)
	}
	f, err := os.CreateTemp(root, ".write-check-*")
	if err != nil {
		return free, free < lowSpaceThreshold, false
	}
	name := f.Name()
	f.Close()
	os.Remove(name)
	return free, free < lowSpaceThreshold, true
}
