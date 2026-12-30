package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

type manifestSignature struct {
	Version        int    `json:"version"`
	Algorithm      string `json:"algorithm"`
	KeyID          string `json:"key_id"`
	ManifestSHA256 string `json:"manifest_sha256"`
	Signature      string `json:"signature"`
}

func validateKeyID(value string) error {
	if !keyIDPattern.MatchString(value) {
		return fmt.Errorf("key-id must match %s", keyIDPattern.String())
	}
	return nil
}

func signManifest(manifestBytes []byte, seed []byte, keyID string) (*manifestSignature, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("signing key must be 32 bytes")
	}
	privateKey := ed25519.NewKeyFromSeed(seed)
	defer zeroBytes(privateKey)
	digest := sha256.Sum256(manifestBytes)
	signature := ed25519.Sign(privateKey, manifestBytes)
	return &manifestSignature{
		Version:        measurementVersion,
		Algorithm:      "ed25519",
		KeyID:          keyID,
		ManifestSHA256: hex.EncodeToString(digest[:]),
		Signature:      base64.StdEncoding.EncodeToString(signature),
	}, nil
}

func parseSignature(data []byte) (*manifestSignature, error) {
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("signature: %w", err)
	}
	allowed := map[string]bool{
		"version":         true,
		"algorithm":       true,
		"key_id":          true,
		"manifest_sha256": true,
		"signature":       true,
	}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("signature: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("signature: missing required field %q", key)
		}
	}
	var parsed manifestSignature
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return nil, fmt.Errorf("signature.version: %w", err)
	}
	for key, target := range map[string]*string{
		"algorithm":       &parsed.Algorithm,
		"key_id":          &parsed.KeyID,
		"manifest_sha256": &parsed.ManifestSHA256,
		"signature":       &parsed.Signature,
	} {
		if err := decodeString(raw[key], target); err != nil {
			return nil, fmt.Errorf("signature.%s: %w", key, err)
		}
	}
	if parsed.Version != measurementVersion {
		return nil, fmt.Errorf("signature.version must be %d", measurementVersion)
	}
	if parsed.Algorithm != "ed25519" {
		return nil, fmt.Errorf("signature.algorithm must be ed25519")
	}
	if err := validateKeyID(parsed.KeyID); err != nil {
		return nil, fmt.Errorf("signature.key_id: %w", err)
	}
	if !sha256HexPattern.MatchString(parsed.ManifestSHA256) {
		return nil, fmt.Errorf("signature.manifest_sha256 must be 64 lowercase hex characters")
	}
	return &parsed, nil
}

func verifySignedManifest(manifestBytes, signatureBytes, publicKey []byte) error {
	if len(publicKey) != ed25519.PublicKeySize {
		return fmt.Errorf("public key must be 32 bytes")
	}
	if allZero(publicKey) {
		return fmt.Errorf("public key must not be all zero")
	}
	parsed, err := parseSignature(signatureBytes)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(manifestBytes)
	if parsed.ManifestSHA256 != hex.EncodeToString(digest[:]) {
		return fmt.Errorf("manifest_sha256 does not match the manifest bytes")
	}
	signatureBytesDecoded, err := base64.StdEncoding.DecodeString(parsed.Signature)
	if err != nil {
		return fmt.Errorf("signature is not standard base64")
	}
	if base64.StdEncoding.EncodeToString(signatureBytesDecoded) != parsed.Signature {
		return fmt.Errorf("signature is not canonical standard base64")
	}
	if len(signatureBytesDecoded) != ed25519.SignatureSize {
		return fmt.Errorf("signature must decode to 64 bytes")
	}
	if !ed25519.Verify(ed25519.PublicKey(publicKey), manifestBytes, signatureBytesDecoded) {
		return fmt.Errorf("signature verification failed")
	}
	parsedManifest, err := parseManifest(manifestBytes)
	if err != nil {
		return err
	}
	if err := validateManifest(parsedManifest); err != nil {
		return err
	}
	if parsedManifest.Placeholder {
		return fmt.Errorf("manifest is a placeholder")
	}
	return nil
}

func writeSignatureFile(path string, signature *manifestSignature) error {
	encoded, err := json.MarshalIndent(signature, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	dir := filepath.Dir(path)
	temp, err := os.CreateTemp(dir, ".manifest-sig-*")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tempName)
		}
	}()
	if err := temp.Chmod(0o644); err != nil {
		_ = temp.Close()
		return err
	}
	if _, err := temp.Write(encoded); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tempName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func zeroBytes(data []byte) {
	for i := range data {
		data[i] = 0
	}
}

func allZero(data []byte) bool {
	for _, b := range data {
		if b != 0 {
			return false
		}
	}
	return true
}
