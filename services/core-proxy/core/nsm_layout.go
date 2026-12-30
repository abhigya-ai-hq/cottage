package core

import "unsafe"

// The Nitro Security Module driver ABI, as defined by the enclave kernel
// module: `struct nsm_raw` is a request iovec followed by a response iovec, and
// each iovec is a 64-bit address and a 64-bit length. The ioctl number
// NSM_IOCTL_REQUEST encodes that 32-byte size, so these structs must match it
// exactly or the kernel reads the response address from the wrong offset.
//
// The layouts live in this file rather than in the Linux-only file so the size
// assertions are checked by `go test` on every platform.
type nsmIOVec struct {
	addr   uintptr
	length uint64
}

type nsmRaw struct {
	request  nsmIOVec
	response nsmIOVec
}

// Compile-time layout assertions. A wrong size is a negative array length and
// fails the build.
var (
	_ [int(unsafe.Sizeof(nsmIOVec{})) - 16]byte
	_ [16 - int(unsafe.Sizeof(nsmIOVec{}))]byte
	_ [int(unsafe.Sizeof(nsmRaw{})) - 32]byte
	_ [32 - int(unsafe.Sizeof(nsmRaw{}))]byte
)

// nsmIOVecSize and nsmRawSize are the sizes the ioctl ABI requires.
const (
	nsmIOVecSize = 16
	nsmRawSize   = 32
)
