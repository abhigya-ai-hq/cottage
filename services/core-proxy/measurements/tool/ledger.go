package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// fileLock is an OS advisory lock that the kernel releases when this process
// exits. Acquisition is non-blocking: a live holder is reported as an error so
// a stuck signer requires explicit manual recovery rather than stale-lock
// guessing.
type fileLock struct {
	file *os.File
}

func acquireFileLock(path string) (*fileLock, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create ledger directory: %w", err)
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open ledger lock: %w", err)
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = file.Close()
		if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
			return nil, fmt.Errorf("ledger is locked by another process; closed on process death, manual recovery required while held")
		}
		return nil, fmt.Errorf("lock ledger: %w", err)
	}
	return &fileLock{file: file}, nil
}

func (lock *fileLock) release() {
	if lock == nil || lock.file == nil {
		return
	}
	_ = unix.Flock(int(lock.file.Fd()), unix.LOCK_UN)
	_ = lock.file.Close()
}

func syncDirectory(dir string) error {
	handle, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("open directory for sync: %w", err)
	}
	defer handle.Close()
	if err := handle.Sync(); err != nil {
		return fmt.Errorf("sync directory: %w", err)
	}
	return nil
}

// writeFileDurable atomically replaces path with data. The temp file, file
// fsync, rename, and directory fsync make the reservation durable before any
// caller proceeds to invoke a private key.
func writeFileDurable(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create directory: %w", err)
	}
	temp, err := os.CreateTemp(dir, ".release-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tempName := temp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tempName)
		}
	}()
	if err := temp.Chmod(perm); err != nil {
		_ = temp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := temp.Write(data); err != nil {
		_ = temp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tempName, path); err != nil {
		return fmt.Errorf("replace %s: %w", path, err)
	}
	cleanup = false
	if err := syncDirectory(dir); err != nil {
		return err
	}
	return nil
}

func originLedgerDir(ledgerDir, canonicalOrigin string) (string, error) {
	sum := sha256.Sum256([]byte(canonicalOrigin))
	subdir := hex.EncodeToString(sum[:])
	return filepath.Join(ledgerDir, subdir), nil
}

type issuanceLedger struct {
	Version     int    `json:"version"`
	Origin      string `json:"origin"`
	MaxSequence string `json:"max_sequence"`
}

func issuanceLedgerPath(ledgerDir, canonicalOrigin string) (string, error) {
	dir, err := originLedgerDir(ledgerDir, canonicalOrigin)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "issuance.json"), nil
}

func issuanceLockPath(ledgerDir, canonicalOrigin string) (string, error) {
	dir, err := originLedgerDir(ledgerDir, canonicalOrigin)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "issuance.lock"), nil
}

func loadIssuanceLedger(path, canonicalOrigin string) (uint64, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, false, nil
		}
		return 0, false, fmt.Errorf("read issuance ledger: %w", err)
	}
	if !utf8Valid(data) {
		return 0, false, fmt.Errorf("issuance ledger is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return 0, false, fmt.Errorf("issuance ledger: %w", err)
	}
	allowed := map[string]bool{"version": true, "origin": true, "max_sequence": true}
	for key := range raw {
		if !allowed[key] {
			return 0, false, fmt.Errorf("issuance ledger: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return 0, false, fmt.Errorf("issuance ledger: missing required field %q", key)
		}
	}
	var parsed issuanceLedger
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return 0, false, fmt.Errorf("issuance ledger.version: %w", err)
	}
	if err := decodeString(raw["origin"], &parsed.Origin); err != nil {
		return 0, false, fmt.Errorf("issuance ledger.origin: %w", err)
	}
	if err := decodeString(raw["max_sequence"], &parsed.MaxSequence); err != nil {
		return 0, false, fmt.Errorf("issuance ledger.max_sequence: %w", err)
	}
	if parsed.Version != 1 {
		return 0, false, fmt.Errorf("issuance ledger.version must be 1")
	}
	if parsed.Origin != canonicalOrigin {
		return 0, false, fmt.Errorf("issuance ledger.origin does not match %s", canonicalOrigin)
	}
	high, err := parseCanonicalSequence(parsed.MaxSequence)
	if err != nil {
		return 0, false, fmt.Errorf("issuance ledger.max_sequence: %w", err)
	}
	return high, true, nil
}

type keyIDBinding struct {
	KeyID                             string `json:"key_id"`
	Origin                            string `json:"origin"`
	ReleasePublicKey                  string `json:"release_public_key"`
	ReleasePublicKeyFingerprintSHA256 string `json:"release_public_key_fingerprint_sha256"`
}

type keyIDIndex struct {
	Version int            `json:"version"`
	Keys    []keyIDBinding `json:"keys"`
}

func keyIDIndexPath(ledgerDir string) string {
	return filepath.Join(ledgerDir, "key-ids.json")
}

func keyIDIndexLockPath(ledgerDir string) string {
	return filepath.Join(ledgerDir, "key-ids.lock")
}

func releasePublicKeyFingerprint(releasePublicKey string) (string, error) {
	keyBytes, err := decodeCanonicalReleasePublicKey(releasePublicKey, "key_id index release_public_key")
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(keyBytes)
	return hex.EncodeToString(sum[:]), nil
}

func loadKeyIDIndex(path string) (*keyIDIndex, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &keyIDIndex{Version: 1, Keys: []keyIDBinding{}}, nil
		}
		return nil, fmt.Errorf("read key_id index: %w", err)
	}
	if !utf8Valid(data) {
		return nil, fmt.Errorf("key_id index is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("key_id index: %w", err)
	}
	allowed := map[string]bool{"version": true, "keys": true}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("key_id index: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("key_id index: missing required field %q", key)
		}
	}
	index := &keyIDIndex{}
	if err := decodeStrict(raw["version"], &index.Version); err != nil {
		return nil, fmt.Errorf("key_id index.version: %w", err)
	}
	if index.Version != 1 {
		return nil, fmt.Errorf("key_id index.version must be 1")
	}
	keysRaw := strings.TrimSpace(string(raw["keys"]))
	if len(keysRaw) == 0 || keysRaw[0] != '[' {
		return nil, fmt.Errorf("key_id index.keys must be an array")
	}
	var entries []json.RawMessage
	if err := json.Unmarshal([]byte(keysRaw), &entries); err != nil {
		return nil, fmt.Errorf("key_id index.keys: invalid array")
	}
	seenKeyIDs := make(map[string]bool)
	index.Keys = make([]keyIDBinding, 0, len(entries))
	for position, entryRaw := range entries {
		label := fmt.Sprintf("key_id index.keys[%d]", position)
		entry, err := decodeObject(entryRaw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", label, err)
		}
		entryAllowed := map[string]bool{
			"key_id": true, "origin": true, "release_public_key": true,
			"release_public_key_fingerprint_sha256": true,
		}
		for key := range entry {
			if !entryAllowed[key] {
				return nil, fmt.Errorf("%s: unknown field %q", label, key)
			}
		}
		for key := range entryAllowed {
			if _, ok := entry[key]; !ok {
				return nil, fmt.Errorf("%s: missing required field %q", label, key)
			}
		}
		var binding keyIDBinding
		for key, target := range map[string]*string{
			"key_id": &binding.KeyID, "origin": &binding.Origin,
			"release_public_key":                    &binding.ReleasePublicKey,
			"release_public_key_fingerprint_sha256": &binding.ReleasePublicKeyFingerprintSHA256,
		} {
			if err := decodeString(entry[key], target); err != nil {
				return nil, fmt.Errorf("%s.%s: %w", label, key, err)
			}
		}
		if err := validateReleaseIdentifier(binding.KeyID, label+".key_id"); err != nil {
			return nil, err
		}
		if err := validateCanonicalOrigin(binding.Origin); err != nil {
			return nil, fmt.Errorf("%s.origin: %w", label, err)
		}
		fingerprint, err := releasePublicKeyFingerprint(binding.ReleasePublicKey)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", label, err)
		}
		if !sha256HexPattern.MatchString(binding.ReleasePublicKeyFingerprintSHA256) ||
			binding.ReleasePublicKeyFingerprintSHA256 != fingerprint {
			return nil, fmt.Errorf("%s.release_public_key_fingerprint_sha256 does not match release_public_key", label)
		}
		if seenKeyIDs[binding.KeyID] {
			return nil, fmt.Errorf("key_id index: duplicate key_id %q", binding.KeyID)
		}
		seenKeyIDs[binding.KeyID] = true
		index.Keys = append(index.Keys, binding)
	}
	if index.Keys == nil {
		index.Keys = []keyIDBinding{}
	}
	return index, nil
}

func saveKeyIDIndex(path string, index *keyIDIndex) error {
	if index.Keys == nil {
		index.Keys = []keyIDBinding{}
	}
	encoded, err := json.MarshalIndent(index, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeFileDurable(path, encoded, 0o600)
}

// reserveKeyIDBinding durably records the exclusive binding of key_id to one
// (origin, release_public_key) pair. Repeating the exact same binding is
// idempotent; reusing key_id for another origin or another key fails closed.
func reserveKeyIDBinding(path, keyID, origin, releasePublicKey string) (bool, error) {
	index, err := loadKeyIDIndex(path)
	if err != nil {
		return false, err
	}
	fingerprint, err := releasePublicKeyFingerprint(releasePublicKey)
	if err != nil {
		return false, err
	}
	for _, binding := range index.Keys {
		if binding.KeyID != keyID {
			continue
		}
		if binding.Origin == origin && binding.ReleasePublicKey == releasePublicKey &&
			binding.ReleasePublicKeyFingerprintSHA256 == fingerprint {
			return false, nil
		}
		return false, fmt.Errorf("key_id %q is already bound to origin %q and release public-key fingerprint %s; a key_id must be unique and never reused for another origin or release key", keyID, binding.Origin, binding.ReleasePublicKeyFingerprintSHA256)
	}
	index.Keys = append(index.Keys, keyIDBinding{
		KeyID:                             keyID,
		Origin:                            origin,
		ReleasePublicKey:                  releasePublicKey,
		ReleasePublicKeyFingerprintSHA256: fingerprint,
	})
	if err := saveKeyIDIndex(path, index); err != nil {
		return false, fmt.Errorf("write key_id index: %w", err)
	}
	return true, nil
}

func saveIssuanceLedger(path, canonicalOrigin, maxSequence string) error {
	encoded, err := json.MarshalIndent(issuanceLedger{
		Version:     1,
		Origin:      canonicalOrigin,
		MaxSequence: maxSequence,
	}, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeFileDurable(path, encoded, 0o600)
}

type signerReservation struct {
	Sequence     string `json:"sequence"`
	PolicySHA256 string `json:"policy_sha256"`
}

type signerLedger struct {
	Version      int                 `json:"version"`
	Origin       string              `json:"origin"`
	Reservations []signerReservation `json:"reservations"`
}

func signerLedgerPath(ledgerDir, canonicalOrigin string) (string, error) {
	dir, err := originLedgerDir(ledgerDir, canonicalOrigin)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "ledger.json"), nil
}

func signerLockPath(ledgerDir, canonicalOrigin string) (string, error) {
	dir, err := originLedgerDir(ledgerDir, canonicalOrigin)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "ledger.lock"), nil
}

func loadSignerLedger(path, canonicalOrigin string) (*signerLedger, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &signerLedger{Version: 1, Origin: canonicalOrigin, Reservations: []signerReservation{}}, nil
		}
		return nil, fmt.Errorf("read signer ledger: %w", err)
	}
	if !utf8Valid(data) {
		return nil, fmt.Errorf("signer ledger is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("signer ledger: %w", err)
	}
	allowed := map[string]bool{"version": true, "origin": true, "reservations": true}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("signer ledger: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("signer ledger: missing required field %q", key)
		}
	}
	ledger := &signerLedger{}
	if err := decodeStrict(raw["version"], &ledger.Version); err != nil {
		return nil, fmt.Errorf("signer ledger.version: %w", err)
	}
	if err := decodeString(raw["origin"], &ledger.Origin); err != nil {
		return nil, fmt.Errorf("signer ledger.origin: %w", err)
	}
	if ledger.Version != 1 {
		return nil, fmt.Errorf("signer ledger.version must be 1")
	}
	if ledger.Origin != canonicalOrigin {
		return nil, fmt.Errorf("signer ledger.origin does not match %s", canonicalOrigin)
	}
	entriesRaw, ok := raw["reservations"]
	if !ok {
		return nil, fmt.Errorf("signer ledger: missing reservations")
	}
	trimmedEntries := strings.TrimSpace(string(entriesRaw))
	if len(trimmedEntries) == 0 || trimmedEntries[0] != '[' {
		return nil, fmt.Errorf("signer ledger.reservations must be an array")
	}
	var entries []json.RawMessage
	if err := json.Unmarshal([]byte(trimmedEntries), &entries); err != nil {
		return nil, fmt.Errorf("signer ledger.reservations: invalid array")
	}
	ledger.Reservations = make([]signerReservation, 0, len(entries))
	seenSequences := make(map[string]bool)
	var previousSequence uint64
	for index, entryRaw := range entries {
		entry, err := decodeObject(entryRaw)
		if err != nil {
			return nil, fmt.Errorf("signer ledger.reservations[%d]: %w", index, err)
		}
		entryAllowed := map[string]bool{"sequence": true, "policy_sha256": true}
		for key := range entry {
			if !entryAllowed[key] {
				return nil, fmt.Errorf("signer ledger.reservations[%d]: unknown field %q", index, key)
			}
		}
		for key := range entryAllowed {
			if _, ok := entry[key]; !ok {
				return nil, fmt.Errorf("signer ledger.reservations[%d]: missing field %q", index, key)
			}
		}
		var reservation signerReservation
		if err := decodeString(entry["sequence"], &reservation.Sequence); err != nil {
			return nil, fmt.Errorf("signer ledger.reservations[%d].sequence: %w", index, err)
		}
		if err := decodeString(entry["policy_sha256"], &reservation.PolicySHA256); err != nil {
			return nil, fmt.Errorf("signer ledger.reservations[%d].policy_sha256: %w", index, err)
		}
		sequence, err := parseCanonicalSequence(reservation.Sequence)
		if err != nil {
			return nil, fmt.Errorf("signer ledger.reservations[%d].sequence: %w", index, err)
		}
		if !sha256HexPattern.MatchString(reservation.PolicySHA256) {
			return nil, fmt.Errorf("signer ledger.reservations[%d].policy_sha256 must be 64 lowercase hex characters", index)
		}
		if seenSequences[reservation.Sequence] {
			return nil, fmt.Errorf("signer ledger.reservations has duplicate sequence %s", reservation.Sequence)
		}
		if index > 0 && sequence <= previousSequence {
			return nil, fmt.Errorf("signer ledger.reservations must be strictly ascending by sequence")
		}
		seenSequences[reservation.Sequence] = true
		previousSequence = sequence
		ledger.Reservations = append(ledger.Reservations, reservation)
	}
	if ledger.Reservations == nil {
		ledger.Reservations = []signerReservation{}
	}
	return ledger, nil
}

func saveSignerLedger(path string, ledger *signerLedger) error {
	if ledger.Reservations == nil {
		ledger.Reservations = []signerReservation{}
	}
	encoded, err := json.MarshalIndent(ledger, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeFileDurable(path, encoded, 0o600)
}

// reservePolicySequence validates the ledger transition and durably records a
// new reservation before any signature is produced. Existing identical
// reservations at the highest sequence are idempotent; lower, conflicting, or
// malformed transitions fail closed.
func reservePolicySequence(ledgerPath, canonicalOrigin, sequence, policyHash string) (*signerLedger, bool, error) {
	ledger, err := loadSignerLedger(ledgerPath, canonicalOrigin)
	if err != nil {
		return nil, false, err
	}
	sequenceValue, err := parseCanonicalSequence(sequence)
	if err != nil {
		return nil, false, fmt.Errorf("sequence: %w", err)
	}
	var highest uint64
	if len(ledger.Reservations) > 0 {
		last := ledger.Reservations[len(ledger.Reservations)-1]
		highest, err = parseCanonicalSequence(last.Sequence)
		if err != nil {
			return nil, false, fmt.Errorf("signer ledger: %w", err)
		}
		for _, reservation := range ledger.Reservations {
			if reservation.Sequence != sequence {
				continue
			}
			if reservation.PolicySHA256 != policyHash {
				return nil, false, fmt.Errorf("sequence %s is already reserved for a different policy (conflict)", sequence)
			}
			if sequenceValue < highest {
				return nil, false, fmt.Errorf("sequence %s is lower than the highest reserved sequence %s (downgrade)", sequence, last.Sequence)
			}
			// Identical reservation at the current highest sequence: retry is safe.
			return ledger, false, nil
		}
		if sequenceValue < highest {
			return nil, false, fmt.Errorf("sequence %s is lower than the highest reserved sequence %s (downgrade)", sequence, last.Sequence)
		}
		if sequenceValue == highest {
			return nil, false, fmt.Errorf("sequence %s already reserved for a different policy (conflict)", sequence)
		}
	}
	ledger.Reservations = append(ledger.Reservations, signerReservation{Sequence: sequence, PolicySHA256: policyHash})
	if err := saveSignerLedger(ledgerPath, ledger); err != nil {
		return nil, false, fmt.Errorf("write signer ledger: %w", err)
	}
	return ledger, true, nil
}
