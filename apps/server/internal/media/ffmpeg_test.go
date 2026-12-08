package media

import "testing"

func TestLastPacketEndMs(t *testing.T) {
	if got := lastPacketEndMs("0.000000,0.033000,1\n65.960000,0.033000,1\n65.990000,0.033000,1\n"); got != 66023 {
		t.Fatalf("got %d", got)
	}
	if got := lastPacketEndMs(""); got != 0 {
		t.Fatalf("empty got %d", got)
	}
}
