//go:build nitro && !linux

package core

import "errors"

// requestNSMDocument is unavailable off Linux: the Nitro Security Module is a
// character device in the enclave kernel.
func requestNSMDocument(device string, nonce, publicKey []byte) ([]byte, error) {
	_ = device
	_ = nonce
	_ = publicKey
	return nil, errors.New("the Nitro Security Module requires Linux")
}
