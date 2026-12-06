package paths

import (
	"fmt"
	"path/filepath"
	"strings"
)

// SafeRel validates a database-stored relative path and returns it cleaned.
func SafeRel(rel string) (string, error) {
	if rel == "" {
		return "", fmt.Errorf("empty path")
	}
	if filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") {
		return "", fmt.Errorf("absolute path rejected")
	}
	clean := filepath.Clean(rel)
	if clean == "." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) || clean == ".." {
		return "", fmt.Errorf("path traversal rejected")
	}
	for _, part := range strings.Split(clean, string(filepath.Separator)) {
		if part == ".." {
			return "", fmt.Errorf("path traversal rejected")
		}
	}
	return clean, nil
}

// Join resolves rel under root and asserts the result stays inside root.
func Join(root, rel string) (string, error) {
	safe, err := SafeRel(rel)
	if err != nil {
		return "", err
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	full := filepath.Join(absRoot, safe)
	check := filepath.Clean(full)
	if check != absRoot && !strings.HasPrefix(check, absRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes root")
	}
	return check, nil
}
