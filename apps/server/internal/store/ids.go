package store

import "nslcollector/internal/ids"

func idsForChunk(sessionID string, seq int) string {
	_ = sessionID
	return ids.New("chk") + "-" + itoa(seq)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
