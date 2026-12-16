//go:build windows

package media

import "os"

// Windows portable directory fsync through os.File.Sync is unavailable for
// directory handles. Publication uses the rooted hard-link fallback; callers
// must treat Windows directory durability as unverified.
func syncDirectoryHandle(dir *os.File) error {
	return nil
}
