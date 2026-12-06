package events

import (
	"encoding/json"
	"sync"
	"time"
)

// Bus is a tiny in-process fan-out for SSE progress updates.
type Bus struct {
	mu   sync.Mutex
	subs map[chan []byte]struct{}
}

func NewBus() *Bus { return &Bus{subs: map[chan []byte]struct{}{}} }

func (b *Bus) Subscribe() chan []byte {
	ch := make(chan []byte, 64)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	b.mu.Unlock()
	return ch
}

func (b *Bus) Unsubscribe(ch chan []byte) {
	b.mu.Lock()
	delete(b.subs, ch)
	b.mu.Unlock()
	close(ch)
}

func (b *Bus) Publish(kind string, payload any) {
	msg, err := json.Marshal(map[string]any{"type": kind, "atMs": time.Now().UnixMilli(), "payload": payload})
	if err != nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		select {
		case ch <- msg:
		default: // slow client: drop rather than block recording paths
		}
	}
}
