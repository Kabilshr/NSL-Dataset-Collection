package ids

import (
	"crypto/rand"
	"encoding/hex"
)

// New returns a prefixed random identifier, e.g. "ses_9f2c...".
func New(prefix string) string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return prefix + "_" + hex.EncodeToString(b)
}

// Token returns a 32-byte random hex token for ingest authorization.
func Token() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
