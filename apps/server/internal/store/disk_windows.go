//go:build windows

package store

import "os"

const lowSpaceThreshold int64 = 2 << 30

// CheckVolume reports free bytes (unknown on windows), low-space flag and writability.
func CheckVolume(root string) (free int64, low bool, writable bool) {
	f, err := os.CreateTemp(root, ".write-check-*")
	if err != nil {
		return 0, false, false
	}
	name := f.Name()
	f.Close()
	os.Remove(name)
	return 0, false, true
}
