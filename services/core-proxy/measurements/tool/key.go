package main

import (
	"encoding/base64"
	"fmt"
	"strings"
)

const keyLength = 32

// decodeKey32 accepts raw 32 bytes or a textual standard/base64url encoding of
// exactly 32 bytes. Other formats, including hex, are rejected.
func decodeKey32(data []byte) ([]byte, error) {
	if len(data) == keyLength {
		out := append([]byte(nil), data...)
		if allZero(out) {
			return nil, fmt.Errorf("key must not be all zero")
		}
		return out, nil
	}
	text := strings.TrimSpace(string(data))
	if text == "" {
		return nil, fmt.Errorf("key file is empty")
	}
	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, encoding := range encodings {
		decoded, err := encoding.DecodeString(text)
		if err != nil {
			continue
		}
		if len(decoded) != keyLength {
			return nil, fmt.Errorf("key must decode to 32 bytes, got %d", len(decoded))
		}
		if allZero(decoded) {
			return nil, fmt.Errorf("key must not be all zero")
		}
		return decoded, nil
	}
	return nil, fmt.Errorf("key must be raw 32 bytes, standard base64, or base64url of 32 bytes")
}
