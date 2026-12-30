//go:build !nitro

package core

import (
	"crypto/ed25519"
	"encoding/json"
)

// SignDevDocument builds a dev attestation document signed by root.
//
// It is compiled out of Nitro builds: a release binary must not be able to
// mint a document under a dev root.
func SignDevDocument(root ed25519.PrivateKey, payload DevPayload) ([]byte, error) {
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	signature := ed25519.Sign(root, payloadBytes)
	return json.Marshal(devDocument{
		Payload:   encodeBase64Std(payloadBytes),
		Signature: encodeBase64Std(signature),
	})
}
