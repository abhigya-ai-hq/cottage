//go:build nitro && linux

package core

import (
	"bytes"
	"os"
	"testing"
)

// TestRequestNSMDocumentFraming exercises the ioctl boundary with a stubbed
// driver: the device is a regular file, the ioctl copies a CBOR response into
// the buffer the request passed, and the used length is reported through the
// response iovec. It proves the request/response framing, not the kernel.
func TestRequestNSMDocumentFraming(t *testing.T) {
	document := bytes.Repeat([]byte{0x2a}, 128)
	payload := cborBytesWrapper(document)

	original := nsmIoctl
	t.Cleanup(func() { nsmIoctl = original })
	nsmIoctl = func(_ int, raw *nsmRaw, response []byte) error {
		if raw.request.length != uint64(len(NSMDocumentRequest{Nonce: nonceProbe(), PublicKey: keyProbe()}.Encode())) {
			t.Fatalf("request iovec length = %d", raw.request.length)
		}
		copy(response, payload)
		raw.response.length = uint64(len(payload))
		return nil
	}

	device, err := os.CreateTemp(t.TempDir(), "nsm")
	if err != nil {
		t.Fatalf("temp device: %v", err)
	}
	device.Close()

	got, err := requestNSMDocument(device.Name(), nonceProbe(), keyProbe())
	if err != nil {
		t.Fatalf("requestNSMDocument: %v", err)
	}
	if !bytes.Equal(got, document) {
		t.Fatal("the document bytes changed")
	}
}

func TestRequestNSMDocumentRejectsAnUnusableLength(t *testing.T) {
	original := nsmIoctl
	t.Cleanup(func() { nsmIoctl = original })

	device, err := os.CreateTemp(t.TempDir(), "nsm")
	if err != nil {
		t.Fatalf("temp device: %v", err)
	}
	device.Close()

	for _, used := range []uint64{0, nsmResponseSize + 1} {
		nsmIoctl = func(_ int, raw *nsmRaw, _ []byte) error {
			raw.response.length = used
			return nil
		}
		if _, err := requestNSMDocument(device.Name(), nonceProbe(), keyProbe()); err == nil {
			t.Fatalf("used length %d must be rejected", used)
		}
	}
}

func nonceProbe() []byte {
	nonce := make([]byte, NonceLen)
	for index := range nonce {
		nonce[index] = byte(index)
	}
	return nonce
}

func keyProbe() []byte {
	key := make([]byte, KeyLen)
	for index := range key {
		key[index] = 0x40 + byte(index)
	}
	return key
}
