package store_test

import (
	"context"
	"testing"

	"nslcollector/internal/store"
)

// BenchmarkExplorerSamplesInventoryLarge measures the sample inventory at the
// documented synthetic scale (42,000 samples, 84,000 registered artifacts). It
// is not run by go test without -bench; setup time is excluded from the timer.
func BenchmarkExplorerSamplesInventoryLarge(b *testing.B) {
	st, _ := benchExplorerStore(b, 42000)
	q := store.ExplorerQuery{
		Category: "positive", Group: "sign", ReviewState: "reviewed",
		Video: "current", Landmarks: "current", Limit: 50,
	}
	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := st.Explorer(ctx, q); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkExplorerStorageSignLarge measures the storage/sign folder path at the
// same synthetic scale.
func BenchmarkExplorerStorageSignLarge(b *testing.B) {
	st, _ := benchExplorerStore(b, 42000)
	q := store.ExplorerQuery{Category: "storage", Group: "sign", Limit: 50}
	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := st.Explorer(ctx, q); err != nil {
			b.Fatal(err)
		}
	}
}
