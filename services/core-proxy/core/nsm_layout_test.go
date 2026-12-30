package core

import (
	"testing"
	"unsafe"
)

func TestNSMLayoutMatchesTheDriverABI(t *testing.T) {
	if got := unsafe.Sizeof(nsmIOVec{}); got != nsmIOVecSize {
		t.Fatalf("nsmIOVec is %d bytes, the driver ABI is %d", got, nsmIOVecSize)
	}
	if got := unsafe.Sizeof(nsmRaw{}); got != nsmRawSize {
		t.Fatalf("nsmRaw is %d bytes, the driver ABI is %d", got, nsmRawSize)
	}
	if unsafe.Offsetof(nsmRaw{}.response) != nsmIOVecSize {
		t.Fatalf("the response iovec must start at offset %d", nsmIOVecSize)
	}
}
