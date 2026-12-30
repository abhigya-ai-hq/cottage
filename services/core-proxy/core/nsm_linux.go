//go:build nitro && linux

package core

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/unix"
)

// nsmIoctlRequest is _IOWR(0x0A, 0, struct nsm_raw) with the kernel's 32-byte
// struct nsm_raw: (3 << 30) | (32 << 16) | (0x0A << 8) | 0.
const nsmIoctlRequest = 0xC0200A00

// nsmResponseSize is the buffer the driver fills. It is this file's choice, not
// a driver limit: the kernel's `NSM_RESPONSE_MAX_SIZE` is 0x3000 (12 KiB) and
// the driver truncates its response to the length the caller passes, so a
// 64 KiB buffer is always enough for a Nitro document and its certificate
// chain.
const nsmResponseSize = 64 << 10

// nsmIoctl is the ioctl boundary. It is a variable so a test can exercise the
// request and response framing without an enclave. The response slice is the
// same buffer whose address goes into the raw struct, handed over so a stub can
// fill it without converting an address back to a pointer.
var nsmIoctl = func(fd int, raw *nsmRaw, response []byte) error {
	_ = response
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), nsmIoctlRequest, uintptr(unsafe.Pointer(raw)))
	if errno != 0 {
		return errno
	}
	return nil
}

// requestNSMDocument asks the Nitro Security Module for a document binding
// nonce and publicKey.
//
// The driver reads a CBOR request from the request buffer and writes a CBOR
// response into the response buffer. The used length comes back in the response
// iovec's length field.
func requestNSMDocument(device string, nonce, publicKey []byte) ([]byte, error) {
	request := NSMDocumentRequest{Nonce: nonce, PublicKey: publicKey}.Encode()
	response := make([]byte, nsmResponseSize)

	fd, err := unix.Open(device, unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("nsm device: %w", err)
	}
	defer unix.Close(fd)

	raw := nsmRaw{
		request: nsmIOVec{
			addr:   uintptr(unsafe.Pointer(&request[0])),
			length: uint64(len(request)),
		},
		response: nsmIOVec{
			addr:   uintptr(unsafe.Pointer(&response[0])),
			length: uint64(len(response)),
		},
	}
	if err := nsmIoctl(fd, &raw, response); err != nil {
		return nil, fmt.Errorf("nsm ioctl: %w", err)
	}
	used := raw.response.length
	if used == 0 || used > uint64(len(response)) {
		return nil, errors.New("nsm returned an unusable length")
	}
	return DecodeNSMDocument(response[:used])
}
