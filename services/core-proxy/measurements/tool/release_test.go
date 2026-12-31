package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

const releaseTestOrigin = "https://core.example"

var (
	releaseTestOldPCRs = releasePCRs{
		P0: strings.Repeat("10", 48),
		P1: strings.Repeat("11", 48),
		P2: strings.Repeat("12", 48),
	}
	releaseTestNewPCRs = releasePCRs{
		P0: strings.Repeat("20", 48),
		P1: strings.Repeat("21", 48),
		P2: strings.Repeat("22", 48),
	}
)

func releaseTestOldEntry() releasePolicyEntry {
	return releasePolicyEntry{
		ReleaseID:   "core-2026-11-a",
		ImageSHA256: strings.Repeat("a1", 32),
		Measurement: "core-release-2026-11",
		PCRs:        releaseTestOldPCRs,
	}
}

func releaseTestNewEntry() releasePolicyEntry {
	return releasePolicyEntry{
		ReleaseID:   "core-2026-12-a",
		ImageSHA256: strings.Repeat("b2", 32),
		Measurement: "core-release-2026-12",
		PCRs:        releaseTestNewPCRs,
	}
}

func releaseTestPolicyBytes(origin, sequence string, entries ...releasePolicyEntry) []byte {
	if len(entries) == 0 {
		entries = []releasePolicyEntry{releaseTestOldEntry()}
	}
	data, err := json.Marshal(releasePolicy{
		Version:  2,
		Purpose:  releasePolicyPurpose,
		Origin:   origin,
		Sequence: sequence,
		Entries:  entries,
	})
	if err != nil {
		panic(err)
	}
	return data
}

type releaseTestFixture struct {
	dir            string
	rootID         string
	rootPub        ed25519.PublicKey
	rootPriv       ed25519.PrivateKey
	rootSeed       []byte
	rootKeyPath    string
	releaseKeyID   string
	releasePub     ed25519.PublicKey
	releasePriv    ed25519.PrivateKey
	releaseSeed    []byte
	releasePubPath string
	releaseKeyPath string
	trustRootsPath string
	issuanceDir    string
	ledgerDir      string
}

func newReleaseTestFixture(t *testing.T) *releaseTestFixture {
	t.Helper()
	dir := t.TempDir()
	rootPub, rootPriv, rootSeed := testKey(t)
	releasePub, releasePriv, releaseSeed := testKey(t)
	fixture := &releaseTestFixture{
		dir:            dir,
		rootID:         "release-root-2026-01",
		rootPub:        rootPub,
		rootPriv:       rootPriv,
		rootSeed:       rootSeed,
		rootKeyPath:    writeFile(t, dir, "root.seed", rootSeed),
		releaseKeyID:   "core-example-2026-01-a",
		releasePub:     releasePub,
		releasePriv:    releasePriv,
		releaseSeed:    releaseSeed,
		releasePubPath: writeFile(t, dir, "release.pub", releasePub),
		releaseKeyPath: writeFile(t, dir, "release.seed", releaseSeed),
		trustRootsPath: writeFile(t, dir, "trust-roots.json", []byte(fmt.Sprintf(
			`{"version":1,"roots":[{"id":"%s","public_key":"%s"}]}`,
			"release-root-2026-01",
			base64.RawURLEncoding.EncodeToString(rootPub),
		))),
		issuanceDir: filepath.Join(dir, "issuance"),
		ledgerDir:   filepath.Join(dir, "signer"),
	}
	return fixture
}

func runReleaseCLI(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func (f *releaseTestFixture) certifyArgs(out, keyID, releasePubPath, minSequence, maxSequence string) []string {
	return []string{
		"certify",
		"--root-key-file", f.rootKeyPath,
		"--root-id", f.rootID,
		"--release-public-key", releasePubPath,
		"--key-id", keyID,
		"--origin", releaseTestOrigin,
		"--min-sequence", minSequence,
		"--max-sequence", maxSequence,
		"--issuance-ledger-dir", f.issuanceDir,
		"--out", out,
	}
}

func (f *releaseTestFixture) mustCertify(t *testing.T, name, keyID, releasePubPath, minSequence, maxSequence string) string {
	t.Helper()
	out := filepath.Join(f.dir, name)
	code, _, stderr := runReleaseCLI(f.certifyArgs(out, keyID, releasePubPath, minSequence, maxSequence)...)
	if code != 0 {
		t.Fatalf("certify failed: %s", stderr)
	}
	return out
}

func (f *releaseTestFixture) signReleaseArgs(policyPath, certificatePath, releaseKeyPath, ledgerDir, out string) []string {
	return []string{
		"sign-release",
		"--policy", policyPath,
		"--certificate", certificatePath,
		"--trust-roots", f.trustRootsPath,
		"--release-key-file", releaseKeyPath,
		"--ledger-dir", ledgerDir,
		"--out", out,
	}
}

func writeReleasePolicyFile(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	return writeFile(t, dir, name, data)
}

func decodeBundleFile(t *testing.T, path string) (*releaseBundle, []byte, []byte) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read bundle: %v", err)
	}
	if len(data) > maxReleaseBundleBytes {
		t.Fatalf("bundle exceeds ceiling: %d", len(data))
	}
	raw, err := decodeObject(data)
	if err != nil {
		t.Fatalf("bundle object: %v", err)
	}
	expected := []string{"version", "root_id", "certificate", "certificate_signature", "policy", "policy_signature"}
	if len(raw) != len(expected) {
		t.Fatalf("bundle keys = %d, want %d", len(raw), len(expected))
	}
	for _, key := range expected {
		if _, ok := raw[key]; !ok {
			t.Fatalf("bundle missing key %q", key)
		}
	}
	var bundle releaseBundle
	if err := json.Unmarshal(data, &bundle); err != nil {
		t.Fatalf("unmarshal bundle: %v", err)
	}
	if bundle.Version != 1 || bundle.RootID != "release-root-2026-01" {
		t.Fatalf("unexpected bundle header: %+v", bundle)
	}
	policyBytes, err := decodeCanonicalBase64URL(bundle.Policy, 0, "bundle.policy")
	if err != nil {
		t.Fatalf("bundle policy encoding: %v", err)
	}
	return &bundle, policyBytes, data
}

func TestCertifyAndSignReleaseRoundTrip(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	certData, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatalf("read certificate: %v", err)
	}
	certFile, certBytes, certSignature, err := readCertificateFile(certData)
	if err != nil {
		t.Fatalf("parse certificate file: %v", err)
	}
	if certFile.RootID != fixture.rootID {
		t.Fatalf("certificate root_id = %q", certFile.RootID)
	}
	if !strings.HasPrefix(certFile.Certificate, "") || strings.Contains(certFile.Certificate, "=") {
		t.Fatalf("certificate is not unpadded base64url: %q", certFile.Certificate)
	}
	if len(certSignature) != ed25519.SignatureSize {
		t.Fatalf("certificate signature length = %d", len(certSignature))
	}
	parsedCert, err := parseReleaseCertificate(certBytes)
	if err != nil {
		t.Fatalf("parse certificate payload: %v", err)
	}
	if parsedCert.Version != 1 || parsedCert.Purpose != releaseCertificatePurpose ||
		parsedCert.Service != "core-proxy" || parsedCert.Origin != releaseTestOrigin ||
		parsedCert.RootID != fixture.rootID || parsedCert.KeyID != fixture.releaseKeyID ||
		parsedCert.ReleasePublicKey != base64.RawURLEncoding.EncodeToString(fixture.releasePub) ||
		parsedCert.MinSequence != "1" || parsedCert.MaxSequence != "100" {
		t.Fatalf("unexpected certificate payload: %+v", parsedCert)
	}
	certMessage := append([]byte(releaseCertificatePrefix), certBytes...)
	if !ed25519.Verify(fixture.rootPub, certMessage, certSignature) {
		t.Fatal("certificate signature did not verify under root key")
	}
	if ed25519.Verify(fixture.rootPub, append([]byte(releaseCertificatePurpose), certBytes...), certSignature) {
		t.Fatal("certificate signature verified without NUL domain separator")
	}
	tampered := append([]byte(nil), certBytes...)
	tampered[len(tampered)-2] ^= 0x01
	if ed25519.Verify(fixture.rootPub, append([]byte(releaseCertificatePrefix), tampered...), certSignature) {
		t.Fatal("certificate signature verified over mutated payload")
	}

	policyBytes := releaseTestPolicyBytes(releaseTestOrigin, "41")
	policyPath := writeReleasePolicyFile(t, fixture.dir, "policy-41.json", policyBytes)
	bundlePath := filepath.Join(fixture.dir, "bundle.json")
	code, stdout, stderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, bundlePath)...)
	if code != 0 {
		t.Fatalf("sign-release failed: %s", stderr)
	}
	if !strings.Contains(stdout, "signed release bundle") {
		t.Fatalf("unexpected stdout: %q", stdout)
	}
	bundle, bundlePolicyBytes, bundleData := decodeBundleFile(t, bundlePath)
	if !bytes.Equal(bundlePolicyBytes, policyBytes) {
		t.Fatal("bundle policy bytes differ from exact input policy bytes")
	}
	bundleCertBytes, err := decodeCanonicalBase64URL(bundle.Certificate, 0, "bundle.certificate")
	if err != nil || !bytes.Equal(bundleCertBytes, certBytes) {
		t.Fatalf("bundle certificate bytes changed: %v", err)
	}
	bundleCertSig, err := decodeCanonicalBase64URL(bundle.CertificateSignature, ed25519.SignatureSize, "bundle.certificate_signature")
	if err != nil || !bytes.Equal(bundleCertSig, certSignature) {
		t.Fatalf("bundle certificate signature changed: %v", err)
	}
	bundlePolicySig, err := decodeCanonicalBase64URL(bundle.PolicySignature, ed25519.SignatureSize, "bundle.policy_signature")
	if err != nil {
		t.Fatalf("bundle policy signature encoding: %v", err)
	}
	if !ed25519.Verify(fixture.releasePub, append([]byte(releasePolicyPrefix), policyBytes...), bundlePolicySig) {
		t.Fatal("policy signature did not verify over prefix || exact policy bytes")
	}
	if ed25519.Verify(fixture.releasePub, append([]byte(releasePolicyPurpose), policyBytes...), bundlePolicySig) {
		t.Fatal("policy signature verified without NUL domain separator")
	}
	tamperedPolicy := append([]byte(nil), policyBytes...)
	tamperedPolicy[len(tamperedPolicy)-2] ^= 0x01
	if ed25519.Verify(fixture.releasePub, append([]byte(releasePolicyPrefix), tamperedPolicy...), bundlePolicySig) {
		t.Fatal("policy signature verified over mutated policy bytes")
	}
	if len(bundleData) > maxReleaseBundleBytes {
		t.Fatalf("bundle size %d exceeds ceiling", len(bundleData))
	}

	// The durable signer ledger records the reserved sequence and exact policy hash.
	ledgerPath, err := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	if err != nil {
		t.Fatalf("ledger path: %v", err)
	}
	ledger, err := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if err != nil {
		t.Fatalf("load signer ledger: %v", err)
	}
	if len(ledger.Reservations) != 1 || ledger.Reservations[0].Sequence != "41" ||
		ledger.Reservations[0].PolicySHA256 != sha256HexString(policyBytes) {
		t.Fatalf("unexpected signer ledger reservation: %+v", ledger.Reservations)
	}
}

func sha256HexString(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestCertifyAndSignReleaseAcceptDocumentedKeyEncodings(t *testing.T) {
	forms := map[string][]byte{}
	_, rootPriv, rootSeed := testKey(t)
	_, releasePriv, releaseSeed := testKey(t)
	_ = rootPriv
	_ = releasePriv
	forms["raw"] = rootSeed
	forms["std"] = []byte(base64.StdEncoding.EncodeToString(rootSeed) + "\n")
	forms["stdraw"] = []byte(base64.RawStdEncoding.EncodeToString(rootSeed))
	forms["url"] = []byte(base64.URLEncoding.EncodeToString(rootSeed))
	forms["urlraw"] = []byte(base64.RawURLEncoding.EncodeToString(rootSeed))

	for name, rootContent := range forms {
		t.Run("root-"+name, func(t *testing.T) {
			fixture := newReleaseTestFixture(t)
			rootPub := ed25519.NewKeyFromSeed(rootSeed).Public().(ed25519.PublicKey)
			fixture.rootPub = rootPub
			fixture.rootSeed = rootSeed
			fixture.rootKeyPath = writeFile(t, fixture.dir, "root.seed", rootContent)
			fixture.trustRootsPath = writeFile(t, fixture.dir, "trust-roots.json", []byte(fmt.Sprintf(
				`{"version":1,"roots":[{"id":"%s","public_key":"%s"}]}`,
				fixture.rootID, base64.RawURLEncoding.EncodeToString(rootPub),
			)))
			certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
			policyPath := writeReleasePolicyFile(t, fixture.dir, "policy.json", releaseTestPolicyBytes(releaseTestOrigin, "41"))
			bundlePath := filepath.Join(fixture.dir, "bundle.json")
			code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, bundlePath)...)
			if code != 0 {
				t.Fatalf("sign-release failed: %s", stderr)
			}
			decodeBundleFile(t, bundlePath)
		})
	}

	for name, keyContent := range map[string][]byte{
		"raw":    releaseSeed,
		"std":    []byte(base64.StdEncoding.EncodeToString(releaseSeed)),
		"stdraw": []byte(base64.RawStdEncoding.EncodeToString(releaseSeed)),
		"url":    []byte(base64.URLEncoding.EncodeToString(releaseSeed) + "\n"),
		"urlraw": []byte(base64.RawURLEncoding.EncodeToString(releaseSeed)),
	} {
		t.Run("release-key-"+name, func(t *testing.T) {
			fixture := newReleaseTestFixture(t)
			fixture.releasePub = ed25519.NewKeyFromSeed(releaseSeed).Public().(ed25519.PublicKey)
			fixture.releasePubPath = writeFile(t, fixture.dir, "release.pub",
				[]byte(base64.StdEncoding.EncodeToString(fixture.releasePub)))
			fixture.releaseKeyPath = writeFile(t, fixture.dir, "release.seed", keyContent)
			certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
			policyPath := writeReleasePolicyFile(t, fixture.dir, "policy.json", releaseTestPolicyBytes(releaseTestOrigin, "41"))
			bundlePath := filepath.Join(fixture.dir, "bundle.json")
			code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, bundlePath)...)
			if code != 0 {
				t.Fatalf("sign-release failed: %s", stderr)
			}
			decodeBundleFile(t, bundlePath)
		})
	}

	t.Run("hex-rejected", func(t *testing.T) {
		fixture := newReleaseTestFixture(t)
		hexSeed := writeFile(t, fixture.dir, "root.hex", []byte(hex.EncodeToString(fixture.rootSeed)))
		fixture.rootKeyPath = hexSeed
		out := filepath.Join(fixture.dir, "certificate.json")
		if code, _, _ := runReleaseCLI(fixture.certifyArgs(out, fixture.releaseKeyID, fixture.releasePubPath, "1", "100")...); code == 0 {
			t.Fatal("hex root key was accepted")
		}
	})
}

func TestCertifyLedgerHighWaterMarkAndOverlap(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	issuancePath, err := issuanceLedgerPath(fixture.issuanceDir, releaseTestOrigin)
	if err != nil {
		t.Fatalf("issuance path: %v", err)
	}

	// First issuance must start at 1.
	out := filepath.Join(fixture.dir, "first-bad.json")
	if code, _, _ := runReleaseCLI(fixture.certifyArgs(out, fixture.releaseKeyID, fixture.releasePubPath, "2", "100")...); code == 0 {
		t.Fatal("first issuance with min-sequence 2 was accepted")
	}
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed certify wrote output: %v", err)
	}
	if _, err := os.Stat(issuancePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed certify wrote issuance ledger: %v", err)
	}

	first := fixture.mustCertify(t, "first.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	high, exists, err := loadIssuanceLedger(issuancePath, releaseTestOrigin)
	if err != nil || !exists || high != 100 {
		t.Fatalf("issuance high-water = %d exists=%v err=%v, want 100 true nil", high, exists, err)
	}

	overlaps := []struct{ min, max, name string }{
		{"100", "150", "at-high-water"},
		{"50", "90", "below-high-water"},
		{"99", "100", "overlapping-tail"},
	}
	for _, overlap := range overlaps {
		badOut := filepath.Join(fixture.dir, "overlap-"+overlap.name+".json")
		code, _, stderr := runReleaseCLI(fixture.certifyArgs(badOut, "core-example-2026-01-b", fixture.releasePubPath, overlap.min, overlap.max)...)
		if code == 0 {
			t.Fatalf("overlapping issuance [%s,%s] was accepted", overlap.min, overlap.max)
		}
		if !strings.Contains(stderr, "overlapping issuance") && !strings.Contains(stderr, "above issuance high-water") {
			t.Fatalf("overlap error = %q", stderr)
		}
		if _, err := os.Stat(badOut); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("overlapping certify wrote output: %v", err)
		}
		high, exists, err := loadIssuanceLedger(issuancePath, releaseTestOrigin)
		if err != nil || !exists || high != 100 {
			t.Fatalf("overlap changed high-water: %d exists=%v err=%v", high, exists, err)
		}
	}

	second := fixture.mustCertify(t, "second.json", "core-example-2026-01-b", fixture.releasePubPath, "101", "200")
	high, exists, err = loadIssuanceLedger(issuancePath, releaseTestOrigin)
	if err != nil || !exists || high != 200 {
		t.Fatalf("issuance high-water = %d exists=%v err=%v, want 200 true nil", high, exists, err)
	}
	// A gap above the high-water mark is allowed (failed/skipped ranges cannot be reused).
	third := fixture.mustCertify(t, "third.json", fixture.releaseKeyID, fixture.releasePubPath, "250", "300")
	high, _, _ = loadIssuanceLedger(issuancePath, releaseTestOrigin)
	if high != 300 {
		t.Fatalf("issuance high-water after gap = %d, want 300", high)
	}

	// Every emitted certificate binds exact bytes with the root signature.
	for _, certPath := range []string{first, second, third} {
		data, err := os.ReadFile(certPath)
		if err != nil {
			t.Fatalf("read certificate: %v", err)
		}
		_, certBytes, certSig, err := readCertificateFile(data)
		if err != nil {
			t.Fatalf("parse certificate: %v", err)
		}
		if !ed25519.Verify(fixture.rootPub, append([]byte(releaseCertificatePrefix), certBytes...), certSig) {
			t.Fatalf("certificate %s signature failed", certPath)
		}
	}

	// Corrupt issuance ledger fails closed and does not get overwritten.
	original, _ := os.ReadFile(issuancePath)
	if err := os.WriteFile(issuancePath, []byte(`{"version":1,"origin":"https://core.example","max_sequence":"300"`), 0o600); err != nil {
		t.Fatalf("corrupt ledger: %v", err)
	}
	if code, _, _ := runReleaseCLI(fixture.certifyArgs(filepath.Join(fixture.dir, "corrupt.json"), fixture.releaseKeyID, fixture.releasePubPath, "301", "400")...); code == 0 {
		t.Fatal("corrupt issuance ledger was accepted")
	}
	if err := os.WriteFile(issuancePath, original, 0o600); err != nil {
		t.Fatalf("restore ledger: %v", err)
	}
	// Unreadable ledger path (directory) fails closed.
	badDir := t.TempDir()
	badLedgerPath, _ := issuanceLedgerPath(badDir, releaseTestOrigin)
	if err := os.MkdirAll(badLedgerPath, 0o700); err != nil {
		t.Fatalf("mkdir ledger path: %v", err)
	}
	badArgs := fixture.certifyArgs(filepath.Join(fixture.dir, "unreadable.json"), fixture.releaseKeyID, fixture.releasePubPath, "1", "10")
	for i := range badArgs {
		if badArgs[i] == fixture.issuanceDir {
			badArgs[i] = badDir
		}
	}
	if code, _, _ := runReleaseCLI(badArgs...); code == 0 {
		t.Fatal("unreadable issuance ledger was accepted")
	}
}

func withCertifyOrigin(args []string, origin string) []string {
	out := append([]string(nil), args...)
	for index := range out {
		if out[index] == releaseTestOrigin {
			out[index] = origin
		}
	}
	return out
}

func TestCertifyKeyIDIndexEnforcesGlobalUniqueness(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	indexPath := keyIDIndexPath(fixture.issuanceDir)
	fixture.mustCertify(t, "first.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")

	index, err := loadKeyIDIndex(indexPath)
	if err != nil {
		t.Fatalf("load key_id index: %v", err)
	}
	expectedFingerprint := sha256HexString(fixture.releasePub)
	if len(index.Keys) != 1 || index.Keys[0].KeyID != fixture.releaseKeyID ||
		index.Keys[0].Origin != releaseTestOrigin ||
		index.Keys[0].ReleasePublicKey != base64.RawURLEncoding.EncodeToString(fixture.releasePub) ||
		index.Keys[0].ReleasePublicKeyFingerprintSHA256 != expectedFingerprint {
		t.Fatalf("unexpected key_id index after first certification: %+v", index.Keys)
	}

	// Same key_id at another origin with the same release key is rejected.
	otherOrigin := "https://other.example"
	otherOriginOut := filepath.Join(fixture.dir, "other-origin.json")
	otherArgs := withCertifyOrigin(
		fixture.certifyArgs(otherOriginOut, fixture.releaseKeyID, fixture.releasePubPath, "1", "100"),
		otherOrigin,
	)
	if code, _, stderr := runReleaseCLI(otherArgs...); code == 0 {
		t.Fatal("reused key_id at another origin was accepted")
	} else if !strings.Contains(stderr, "key_id") {
		t.Fatalf("unexpected other-origin key_id error: %s", stderr)
	}
	if _, err := os.Stat(otherOriginOut); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected other-origin certify wrote output: %v", err)
	}
	otherIssuancePath, _ := issuanceLedgerPath(fixture.issuanceDir, otherOrigin)
	if _, err := os.Stat(otherIssuancePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected other-origin certify wrote issuance ledger: %v", err)
	}

	// Same key_id at the same origin with a different release key is rejected.
	otherPub, _, _ := testKey(t)
	otherPubPath := writeFile(t, fixture.dir, "other-release.pub", otherPub)
	otherKeyOut := filepath.Join(fixture.dir, "other-key.json")
	if code, _, stderr := runReleaseCLI(fixture.certifyArgs(otherKeyOut, fixture.releaseKeyID, otherPubPath, "101", "200")...); code == 0 {
		t.Fatal("reused key_id with a different release key was accepted")
	} else if !strings.Contains(stderr, "key_id") {
		t.Fatalf("unexpected different-key key_id error: %s", stderr)
	}
	if _, err := os.Stat(otherKeyOut); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected different-key certify wrote output: %v", err)
	}
	issuancePath, _ := issuanceLedgerPath(fixture.issuanceDir, releaseTestOrigin)
	high, _, err := loadIssuanceLedger(issuancePath, releaseTestOrigin)
	if err != nil || high != 100 {
		t.Fatalf("rejected key reuse changed issuance high-water: %d err=%v", high, err)
	}

	// Repeating the exact same (key_id, origin, release_public_key) binding for
	// a higher sequence range is allowed and keeps one index entry.
	fixture.mustCertify(t, "renewal.json", fixture.releaseKeyID, fixture.releasePubPath, "101", "200")
	index, _ = loadKeyIDIndex(indexPath)
	if len(index.Keys) != 1 || index.Keys[0].KeyID != fixture.releaseKeyID {
		t.Fatalf("renewal changed key_id bindings: %+v", index.Keys)
	}

	// A distinct key_id at another origin is allowed and recorded durably.
	secondKeyID := "core-example-2026-01-b"
	secondOut := filepath.Join(fixture.dir, "other-origin-ok.json")
	secondArgs := withCertifyOrigin(
		fixture.certifyArgs(secondOut, secondKeyID, fixture.releasePubPath, "1", "100"),
		otherOrigin,
	)
	if code, _, stderr := runReleaseCLI(secondArgs...); code != 0 {
		t.Fatalf("distinct key_id at another origin failed: %s", stderr)
	}
	index, _ = loadKeyIDIndex(indexPath)
	if len(index.Keys) != 2 || index.Keys[1].KeyID != secondKeyID || index.Keys[1].Origin != otherOrigin ||
		index.Keys[1].ReleasePublicKeyFingerprintSHA256 != expectedFingerprint {
		t.Fatalf("unexpected key_id index after second origin: %+v", index.Keys)
	}
}

func TestCertifyRejectsCorruptKeyIDIndex(t *testing.T) {
	validKey := "core-example-nonexistent-01-a"
	cases := map[string]string{
		"invalid-json":         `{"version":1`,
		"duplicate-key":        `{"version":1,"version":1,"keys":[]}`,
		"unknown-field":        `{"version":1,"keys":[],"extra":true}`,
		"wrong-version":        `{"version":2,"keys":[]}`,
		"keys-not-array":       `{"version":1,"keys":{}}`,
		"duplicate-key-id":     `{"version":1,"keys":[{"key_id":"` + validKey + `","origin":"https://core.example","release_public_key":"JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0","release_public_key_fingerprint_sha256":"` + sha256HexString([]byte("not-a-key")) + `"},{"key_id":"` + validKey + `","origin":"https://core.example","release_public_key":"JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0","release_public_key_fingerprint_sha256":"` + sha256HexString([]byte("not-a-key")) + `"}]}`,
		"fingerprint-mismatch": `{"version":1,"keys":[{"key_id":"core-example-other-01-a","origin":"https://core.example","release_public_key":"JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0","release_public_key_fingerprint_sha256":"` + strings.Repeat("0", 64) + `"}]}`,
		"bad-origin":           `{"version":1,"keys":[{"key_id":"core-example-other-01-b","origin":"https://Core.example","release_public_key":"JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0","release_public_key_fingerprint_sha256":"` + sha256HexString([]byte("not-a-key")) + `"}]}`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			fixture := newReleaseTestFixture(t)
			indexPath := keyIDIndexPath(fixture.issuanceDir)
			if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
				t.Fatalf("mkdir issuance dir: %v", err)
			}
			if err := os.WriteFile(indexPath, []byte(content), 0o600); err != nil {
				t.Fatalf("write corrupt key_id index: %v", err)
			}
			out := filepath.Join(fixture.dir, "certificate.json")
			if code, _, _ := runReleaseCLI(fixture.certifyArgs(out, fixture.releaseKeyID, fixture.releasePubPath, "1", "100")...); code == 0 {
				t.Fatalf("certify accepted corrupt key_id index %s", name)
			}
			if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("corrupt key_id index wrote certificate: %v", err)
			}
			issuancePath, _ := issuanceLedgerPath(fixture.issuanceDir, releaseTestOrigin)
			if _, err := os.Stat(issuancePath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("corrupt key_id index wrote issuance ledger: %v", err)
			}
		})
	}
}

func TestCertifyConcurrentCrossOriginKeyIDReuse(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	sharedKeyID := "core-example-shared-01-a"
	otherOrigin := "https://other.example"
	outA := filepath.Join(fixture.dir, "shared-a.json")
	outB := filepath.Join(fixture.dir, "shared-b.json")
	argsA := fixture.certifyArgs(outA, sharedKeyID, fixture.releasePubPath, "1", "100")
	argsB := withCertifyOrigin(fixture.certifyArgs(outB, sharedKeyID, fixture.releasePubPath, "1", "100"), otherOrigin)
	cmdA, outBufA, errBufA := newReleaseHelperCommand(argsA...)
	cmdB, outBufB, errBufB := newReleaseHelperCommand(argsB...)
	if err := cmdA.Start(); err != nil {
		t.Fatalf("start A: %v", err)
	}
	if err := cmdB.Start(); err != nil {
		t.Fatalf("start B: %v", err)
	}
	codeA := waitReleaseHelper(cmdA, outBufA, errBufA)
	codeB := waitReleaseHelper(cmdB, outBufB, errBufB)
	successes := 0
	if codeA == 0 {
		successes++
	}
	if codeB == 0 {
		successes++
	}
	if successes != 1 {
		t.Fatalf("concurrent cross-origin key_id successes = %d, want exactly 1; A=%d (%s) B=%d (%s)", successes, codeA, errBufA.String(), codeB, errBufB.String())
	}
	index, err := loadKeyIDIndex(keyIDIndexPath(fixture.issuanceDir))
	if err != nil || len(index.Keys) != 1 || index.Keys[0].KeyID != sharedKeyID {
		t.Fatalf("key_id index after concurrent cross-origin certify: %+v err=%v", index, err)
	}
	if index.Keys[0].Origin != releaseTestOrigin && index.Keys[0].Origin != otherOrigin {
		t.Fatalf("unexpected winning origin: %q", index.Keys[0].Origin)
	}
	if (index.Keys[0].Origin == releaseTestOrigin) != fileExists(outA) {
		t.Fatalf("key_id index origin %q does not match output existence (A=%v B=%v)", index.Keys[0].Origin, fileExists(outA), fileExists(outB))
	}
}

func TestCertifyConcurrentProcessesCannotReuseRange(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	fixture.mustCertify(t, "first.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	outA := filepath.Join(fixture.dir, "concurrent-a.json")
	outB := filepath.Join(fixture.dir, "concurrent-b.json")
	argsA := fixture.certifyArgs(outA, "core-example-2026-01-b", fixture.releasePubPath, "101", "120")
	argsB := fixture.certifyArgs(outB, "core-example-2026-01-c", fixture.releasePubPath, "101", "120")
	cmdA, outBufA, errBufA := newReleaseHelperCommand(argsA...)
	cmdB, outBufB, errBufB := newReleaseHelperCommand(argsB...)
	if err := cmdA.Start(); err != nil {
		t.Fatalf("start A: %v", err)
	}
	if err := cmdB.Start(); err != nil {
		t.Fatalf("start B: %v", err)
	}
	codeA := waitReleaseHelper(cmdA, outBufA, errBufA)
	codeB := waitReleaseHelper(cmdB, outBufB, errBufB)
	successes := 0
	if codeA == 0 {
		successes++
	}
	if codeB == 0 {
		successes++
	}
	if successes != 1 {
		t.Fatalf("concurrent certify successes = %d, want exactly 1; A=%d (%s) B=%d (%s)", successes, codeA, errBufA.String(), codeB, errBufB.String())
	}
	issuancePath, _ := issuanceLedgerPath(fixture.issuanceDir, releaseTestOrigin)
	high, exists, err := loadIssuanceLedger(issuancePath, releaseTestOrigin)
	if err != nil || !exists || high != 120 {
		t.Fatalf("issuance high-water = %d exists=%v err=%v, want 120", high, exists, err)
	}
	// Exactly one output exists and carries [101,120].
	outputs := []string{outA, outB}
	existing := []string{}
	for _, path := range outputs {
		if _, err := os.Stat(path); err == nil {
			existing = append(existing, path)
		}
	}
	if len(existing) != 1 {
		t.Fatalf("successful certify outputs = %d, want 1", len(existing))
	}
	data, _ := os.ReadFile(existing[0])
	_, certBytes, _, err := readCertificateFile(data)
	if err != nil {
		t.Fatalf("parse winning certificate: %v", err)
	}
	parsed, _ := parseReleaseCertificate(certBytes)
	if parsed.MinSequence != "101" || parsed.MaxSequence != "120" {
		t.Fatalf("winning range = [%s,%s]", parsed.MinSequence, parsed.MaxSequence)
	}
}

func (f *releaseTestFixture) signOptions(policyPath, certificatePath, ledgerDir, out string) signReleaseOptions {
	return signReleaseOptions{
		PolicyPath:      policyPath,
		CertificatePath: certificatePath,
		TrustRootsPath:  f.trustRootsPath,
		ReleaseKeyFile:  f.releaseKeyPath,
		LedgerDir:       ledgerDir,
		Out:             out,
	}
}

func TestSignReleaseLedgerReservationsConflictsAndBounds(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	policy41 := releaseTestPolicyBytes(releaseTestOrigin, "41")
	policy41Path := writeReleasePolicyFile(t, fixture.dir, "policy-41.json", policy41)

	firstOut := filepath.Join(fixture.dir, "bundle-41.json")
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policy41Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, firstOut)...); code != 0 {
		t.Fatalf("sign 41 failed: %s", stderr)
	}
	ledgerPath, _ := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	ledger, err := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if err != nil || len(ledger.Reservations) != 1 || ledger.Reservations[0].Sequence != "41" {
		t.Fatalf("ledger after 41: %+v err=%v", ledger, err)
	}

	// Exact repeat under the same certificate is allowed and keeps one reservation.
	repeatOut := filepath.Join(fixture.dir, "bundle-41-repeat.json")
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policy41Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, repeatOut)...); code != 0 {
		t.Fatalf("repeat sign 41 failed: %s", stderr)
	}
	ledger, _ = loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledger.Reservations) != 1 {
		t.Fatalf("repeat reservation count = %d, want 1", len(ledger.Reservations))
	}
	firstBundleBytes, _ := os.ReadFile(firstOut)
	repeatBundleBytes, _ := os.ReadFile(repeatOut)
	if !bytes.Equal(firstBundleBytes, repeatBundleBytes) {
		t.Fatal("deterministic repeated signing produced different bundle bytes")
	}

	// Same sequence with different policy bytes is a conflict.
	conflictPolicy := releaseTestPolicyBytes(releaseTestOrigin, "41", releaseTestNewEntry())
	conflictPath := writeReleasePolicyFile(t, fixture.dir, "policy-41-conflict.json", conflictPolicy)
	conflictOut := filepath.Join(fixture.dir, "bundle-41-conflict.json")
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(conflictPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, conflictOut)...); code == 0 {
		t.Fatal("conflicting same-sequence policy was accepted")
	}
	if _, err := os.Stat(conflictOut); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("conflicting sign wrote output: %v", err)
	}
	ledgerAfterConflict, _ := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledgerAfterConflict.Reservations) != 1 || ledgerAfterConflict.Reservations[0].PolicySHA256 != sha256HexString(policy41) {
		t.Fatalf("conflict changed ledger: %+v", ledgerAfterConflict.Reservations)
	}

	// Lower sequence is rejected.
	policy40Path := writeReleasePolicyFile(t, fixture.dir, "policy-40.json", releaseTestPolicyBytes(releaseTestOrigin, "40"))
	lowerOut := filepath.Join(fixture.dir, "bundle-40.json")
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policy40Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, lowerOut)...); code == 0 {
		t.Fatal("lower sequence was accepted")
	}

	// Higher sequence advances.
	policy42Path := writeReleasePolicyFile(t, fixture.dir, "policy-42.json",
		releaseTestPolicyBytes(releaseTestOrigin, "42", releaseTestOldEntry(), releaseTestNewEntry()))
	policy42Out := filepath.Join(fixture.dir, "bundle-42.json")
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policy42Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, policy42Out)...); code != 0 {
		t.Fatalf("sign 42 failed: %s", stderr)
	}
	ledger, _ = loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledger.Reservations) != 2 || ledger.Reservations[1].Sequence != "42" {
		t.Fatalf("ledger after 42: %+v", ledger.Reservations)
	}

	// Identical policy at an older reserved sequence is now a downgrade.
	oldRepeatOut := filepath.Join(fixture.dir, "bundle-41-after-42.json")
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policy41Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, oldRepeatOut)...); code == 0 {
		t.Fatal("retry of lower reserved sequence after higher reservation was accepted")
	}

	// Certificate range bounds: below min / above max.
	outOfRangeOut := filepath.Join(fixture.dir, "bundle-out-of-range.json")
	for _, sequence := range []string{"101", "0", "041", "9007199254740992"} {
		path := writeReleasePolicyFile(t, fixture.dir, "policy-bad-"+strings.ReplaceAll(sequence, ":", "_")+".json",
			[]byte(fmt.Sprintf(`{"version":2,"purpose":"%s","origin":"%s","sequence":"%s","entries":[{"release_id":"core-2026-13-a","image_sha256":"%s","measurement":"m","pcrs":{"0":"%s","1":"%s","2":"%s"}}]}`,
				releasePolicyPurpose, releaseTestOrigin, sequence, strings.Repeat("c3", 32),
				strings.Repeat("30", 48), strings.Repeat("31", 48), strings.Repeat("32", 48))))
		if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, outOfRangeOut)...); code == 0 {
			t.Fatalf("policy sequence %q was accepted", sequence)
		}
	}
	ledgerAfterBad, _ := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledgerAfterBad.Reservations) != 2 {
		t.Fatalf("rejected policies changed ledger: %+v", ledgerAfterBad.Reservations)
	}

	// Wrong origin is rejected before any reservation.
	wrongOriginPath := writeReleasePolicyFile(t, fixture.dir, "policy-wrong-origin.json",
		releaseTestPolicyBytes("https://other.example", "50"))
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(wrongOriginPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, outOfRangeOut)...); code == 0 {
		t.Fatal("wrong origin policy was accepted")
	}

	// Sequence 100 is the certificate max endpoint and is still inside range.
	policy100Path := writeReleasePolicyFile(t, fixture.dir, "policy-100.json", releaseTestPolicyBytes(releaseTestOrigin, "100"))
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policy100Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "bundle-100.json"))...); code != 0 {
		t.Fatalf("endpoint sequence 100 failed: %s", stderr)
	}
}

func TestSignReleaseRejectsBadCertificateKeysAndTrust(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	policyPath := writeReleasePolicyFile(t, fixture.dir, "policy.json", releaseTestPolicyBytes(releaseTestOrigin, "41"))

	// Wrong release key file (does not match certificate release_public_key).
	_, _, otherSeed := testKey(t)
	otherKeyPath := writeFile(t, fixture.dir, "other.seed", otherSeed)
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, otherKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "wrong-key.json"))...); code == 0 {
		t.Fatal("release key mismatch was accepted")
	}

	// Untrusted root in trust roots file.
	otherRootPub, _, _ := testKey(t)
	untrustedRoots := writeFile(t, fixture.dir, "untrusted-roots.json", []byte(fmt.Sprintf(
		`{"version":1,"roots":[{"id":"release-root-2026-02","public_key":"%s"}]}`,
		base64.RawURLEncoding.EncodeToString(otherRootPub),
	)))
	trustedPath := fixture.trustRootsPath
	fixture.trustRootsPath = untrustedRoots
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "untrusted.json"))...); code == 0 {
		t.Fatal("untrusted root was accepted")
	}
	fixture.trustRootsPath = trustedPath

	// Tampered certificate signature.
	certData, _ := os.ReadFile(certPath)
	certFile, _, _, _ := readCertificateFile(certData)
	sig, _ := base64.RawURLEncoding.DecodeString(certFile.CertificateSignature)
	sig[0] ^= 0x01
	certFile.CertificateSignature = base64.RawURLEncoding.EncodeToString(sig)
	tamperedSigFile, _ := json.Marshal(certFile)
	tamperedCertPath := writeFile(t, fixture.dir, "certificate-bad-sig.json", tamperedSigFile)
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policyPath, tamperedCertPath, fixture.releaseKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "bad-sig.json"))...); code == 0 {
		t.Fatal("tampered certificate signature was accepted")
	}

	// Tampered certificate payload.
	certFile.Certificate = certFile.Certificate + "A"
	tamperedPayloadFile, _ := json.Marshal(certFile)
	tamperedPayloadPath := writeFile(t, fixture.dir, "certificate-bad-payload.json", tamperedPayloadFile)
	if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policyPath, tamperedPayloadPath, fixture.releaseKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "bad-payload.json"))...); code == 0 {
		t.Fatal("tampered certificate payload was accepted")
	}

	// No ledger reservation may result from any of the failures above.
	ledgerPath, _ := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	if _, err := os.Stat(ledgerPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed sign-release wrote signer ledger: %v", err)
	}
}

func TestSignReleaseRejectsCorruptAndUnreadableLedgers(t *testing.T) {
	cases := map[string]func(path string) error{
		"invalid-json": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1`), 0o600)
		},
		"unknown-field": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://core.example","reservations":[],"extra":true}`), 0o600)
		},
		"wrong-origin": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://other.example","reservations":[]}`), 0o600)
		},
		"duplicate-key": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"version":1,"origin":"https://core.example","reservations":[]}`), 0o600)
		},
		"unsorted": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://core.example","reservations":[{"sequence":"42","policy_sha256":"`+strings.Repeat("a", 64)+`"},{"sequence":"41","policy_sha256":"`+strings.Repeat("b", 64)+`"}]}`), 0o600)
		},
		"duplicate-sequence": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://core.example","reservations":[{"sequence":"41","policy_sha256":"`+strings.Repeat("a", 64)+`"},{"sequence":"41","policy_sha256":"`+strings.Repeat("b", 64)+`"}]}`), 0o600)
		},
		"bad-hash": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://core.example","reservations":[{"sequence":"41","policy_sha256":"ABC"}]}`), 0o600)
		},
		"non-canonical-sequence": func(path string) error {
			return os.WriteFile(path, []byte(`{"version":1,"origin":"https://core.example","reservations":[{"sequence":"041","policy_sha256":"`+strings.Repeat("a", 64)+`"}]}`), 0o600)
		},
		"unreadable-directory": func(path string) error {
			return os.MkdirAll(path, 0o700)
		},
	}
	for name, corrupt := range cases {
		t.Run(name, func(t *testing.T) {
			fixture := newReleaseTestFixture(t)
			certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
			ledgerDir := filepath.Join(fixture.dir, "corrupt-ledger")
			ledgerPath, _ := signerLedgerPath(ledgerDir, releaseTestOrigin)
			if err := os.MkdirAll(filepath.Dir(ledgerPath), 0o700); err != nil {
				t.Fatalf("mkdir ledger dir: %v", err)
			}
			if err := corrupt(ledgerPath); err != nil {
				t.Fatalf("write corrupt ledger: %v", err)
			}
			policyPath := writeReleasePolicyFile(t, fixture.dir, "policy.json", releaseTestPolicyBytes(releaseTestOrigin, "41"))
			out := filepath.Join(fixture.dir, "bundle.json")
			if code, _, _ := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, ledgerDir, out)...); code == 0 {
				t.Fatalf("corrupt ledger %s was accepted", name)
			}
			if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("sign with corrupt ledger wrote output: %v", err)
			}
		})
	}
}

func TestSignReleaseRejectsOversizedBundleBeforeReservation(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	entries := make([]releasePolicyEntry, 0, 80)
	for index := 0; index < 80; index++ {
		entries = append(entries, releasePolicyEntry{
			ReleaseID:   fmt.Sprintf("core-2026-12-%02d", index),
			ImageSHA256: strings.Repeat("b2", 32),
			Measurement: fmt.Sprintf("core-release-2026-12-%02d", index),
			PCRs: releasePCRs{
				P0: fmt.Sprintf("%02x", index) + strings.Repeat("20", 47),
				P1: fmt.Sprintf("%02x", index) + strings.Repeat("21", 47),
				P2: fmt.Sprintf("%02x", index) + strings.Repeat("22", 47),
			},
		})
	}
	policy := releaseTestPolicyBytes(releaseTestOrigin, "41", entries...)
	if len(policy) < 8000 {
		t.Fatalf("test policy too small: %d", len(policy))
	}
	policyPath := writeReleasePolicyFile(t, fixture.dir, "policy-large.json", policy)
	out := filepath.Join(fixture.dir, "bundle.json")
	code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, out)...)
	if code == 0 {
		t.Fatal("oversized bundle policy was accepted")
	}
	if !strings.Contains(stderr, "exceed") {
		t.Fatalf("unexpected oversized error: %s", stderr)
	}
	ledgerPath, _ := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	if _, err := os.Stat(ledgerPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oversized bundle reserved ledger entry: %v", err)
	}
}

func TestSignReleaseCrashPointsReserveBeforeSigning(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	policy41 := releaseTestPolicyBytes(releaseTestOrigin, "41")
	policy41Path := writeReleasePolicyFile(t, fixture.dir, "policy-41.json", policy41)
	ledgerPath, _ := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	crashBefore := errors.New("simulated crash before ledger write")
	crashAfterReserve := errors.New("simulated crash after reservation before private key")
	crashAfterSign := errors.New("simulated crash after signing before output")

	// Crash before reservation: no durable ledger, no output.
	out := filepath.Join(fixture.dir, "bundle-before.json")
	err := signRelease(fixture.signOptions(policy41Path, certPath, fixture.ledgerDir, out), releaseHooks{
		beforeReserve: func() error { return crashBefore },
	})
	if !errors.Is(err, crashBefore) {
		t.Fatalf("beforeReserve error = %v", err)
	}
	if _, err := os.Stat(ledgerPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("beforeReserve wrote ledger: %v", err)
	}
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("beforeReserve wrote output: %v", err)
	}

	// Crash after durable reservation but before the private key is invoked.
	err = signRelease(fixture.signOptions(policy41Path, certPath, fixture.ledgerDir, out), releaseHooks{
		afterReserve: func() error { return crashAfterReserve },
	})
	if !errors.Is(err, crashAfterReserve) {
		t.Fatalf("afterReserve error = %v", err)
	}
	ledger, err := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if err != nil || len(ledger.Reservations) != 1 || ledger.Reservations[0].Sequence != "41" ||
		ledger.Reservations[0].PolicySHA256 != sha256HexString(policy41) {
		t.Fatalf("reservation not durable after crash: ledger=%+v err=%v", ledger, err)
	}
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("afterReserve wrote output: %v", err)
	}

	// Retrying the same exact policy after an unused reservation is safe and
	// produces the missing signature without adding a second reservation.
	if err := signRelease(fixture.signOptions(policy41Path, certPath, fixture.ledgerDir, out), releaseHooks{}); err != nil {
		t.Fatalf("retry after reservation crash failed: %v", err)
	}
	ledger, _ = loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledger.Reservations) != 1 {
		t.Fatalf("retry added reservation: %+v", ledger.Reservations)
	}
	decodeBundleFile(t, out)

	// Crash after signing but before output: reservation remains, output absent.
	fixture2 := newReleaseTestFixture(t)
	certPath2 := fixture2.mustCertify(t, "certificate.json", fixture2.releaseKeyID, fixture2.releasePubPath, "1", "100")
	policyPath2 := writeReleasePolicyFile(t, fixture2.dir, "policy-41.json", policy41)
	out2 := filepath.Join(fixture2.dir, "bundle-after-sign.json")
	err = signRelease(fixture2.signOptions(policyPath2, certPath2, fixture2.ledgerDir, out2), releaseHooks{
		afterSign: func() error { return crashAfterSign },
	})
	if !errors.Is(err, crashAfterSign) {
		t.Fatalf("afterSign error = %v", err)
	}
	ledger2Path, _ := signerLedgerPath(fixture2.ledgerDir, releaseTestOrigin)
	ledger2, err := loadSignerLedger(ledger2Path, releaseTestOrigin)
	if err != nil || len(ledger2.Reservations) != 1 {
		t.Fatalf("reservation not durable after sign crash: %+v err=%v", ledger2, err)
	}
	if _, err := os.Stat(out2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("afterSign wrote output: %v", err)
	}

	// A conflicting policy at the reserved sequence is rejected even though no
	// signature was ever emitted.
	conflictPath := writeReleasePolicyFile(t, fixture2.dir, "policy-conflict.json",
		releaseTestPolicyBytes(releaseTestOrigin, "41", releaseTestNewEntry()))
	if code, _, _ := runReleaseCLI(fixture2.signReleaseArgs(conflictPath, certPath2, fixture2.releaseKeyPath, fixture2.ledgerDir, filepath.Join(fixture2.dir, "conflict.json"))...); code == 0 {
		t.Fatal("conflicting policy after crash reservation was accepted")
	}
	// Retry of exact same policy succeeds.
	if code, _, stderr := runReleaseCLI(fixture2.signReleaseArgs(policyPath2, certPath2, fixture2.releaseKeyPath, fixture2.ledgerDir, out2)...); code != 0 {
		t.Fatalf("retry same policy after sign crash failed: %s", stderr)
	}
	decodeBundleFile(t, out2)
}

func TestSignReleaseHeldLockRequiresManualRecovery(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	policyPath := writeReleasePolicyFile(t, fixture.dir, "policy.json", releaseTestPolicyBytes(releaseTestOrigin, "41"))
	lockPath, _ := signerLockPath(fixture.ledgerDir, releaseTestOrigin)
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		t.Fatalf("mkdir lock dir: %v", err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestReleaseHelperProcess$", "--", "hold-lock", lockPath)
	cmd.Env = append(os.Environ(), "GO_WANT_RELEASE_HELPER=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start lock helper: %v", err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || !strings.Contains(line, "locked") {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("lock helper did not signal lock: line=%q err=%v stderr=%s", line, err, stderr.String())
	}

	out := filepath.Join(fixture.dir, "bundle.json")
	code, _, signStderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, out)...)
	if code == 0 {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatal("sign-release succeeded while lock was held")
	}
	if !strings.Contains(signStderr, "locked") {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("unexpected held-lock error: %s", signStderr)
	}
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("held lock produced output: %v", err)
	}

	// Process death releases the OS advisory lock automatically. No stale-lock
	// breaking is attempted while the holder is alive.
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill helper: %v", err)
	}
	_ = stdin.Close()
	if err := cmd.Wait(); err == nil {
		t.Fatal("expected killed helper to exit non-zero")
	}
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policyPath, certPath, fixture.releaseKeyPath, fixture.ledgerDir, out)...); code != 0 {
		t.Fatalf("sign-release after lock holder death failed: %s", stderr)
	}
	decodeBundleFile(t, out)
}

func TestCertifyHeldLockFailsWithoutWritingLedger(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	lockPath, _ := issuanceLockPath(fixture.issuanceDir, releaseTestOrigin)
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		t.Fatalf("mkdir lock dir: %v", err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestReleaseHelperProcess$", "--", "hold-lock", lockPath)
	cmd.Env = append(os.Environ(), "GO_WANT_RELEASE_HELPER=1")
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatalf("start lock helper: %v", err)
	}
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || !strings.Contains(line, "locked") {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("lock helper did not signal lock: %q %v", line, err)
	}
	out := filepath.Join(fixture.dir, "certificate.json")
	code, _, _ := runReleaseCLI(fixture.certifyArgs(out, fixture.releaseKeyID, fixture.releasePubPath, "1", "100")...)
	_ = cmd.Process.Kill()
	_ = stdin.Close()
	_ = cmd.Wait()
	if code == 0 {
		t.Fatal("certify succeeded while issuance lock was held")
	}
	issuancePath, _ := issuanceLedgerPath(fixture.issuanceDir, releaseTestOrigin)
	if _, err := os.Stat(issuancePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("held issuance lock wrote ledger: %v", err)
	}
}

func TestSignReleaseConcurrentWritersSameSequence(t *testing.T) {
	fixture := newReleaseTestFixture(t)
	certPath := fixture.mustCertify(t, "certificate.json", fixture.releaseKeyID, fixture.releasePubPath, "1", "100")
	policyA := releaseTestPolicyBytes(releaseTestOrigin, "41", releaseTestOldEntry())
	policyB := releaseTestPolicyBytes(releaseTestOrigin, "41", releaseTestNewEntry())
	pathA := writeReleasePolicyFile(t, fixture.dir, "policy-a.json", policyA)
	pathB := writeReleasePolicyFile(t, fixture.dir, "policy-b.json", policyB)
	outA := filepath.Join(fixture.dir, "bundle-a.json")
	outB := filepath.Join(fixture.dir, "bundle-b.json")
	cmdA, outBufA, errBufA := newReleaseHelperCommand(fixture.signReleaseArgs(pathA, certPath, fixture.releaseKeyPath, fixture.ledgerDir, outA)...)
	cmdB, outBufB, errBufB := newReleaseHelperCommand(fixture.signReleaseArgs(pathB, certPath, fixture.releaseKeyPath, fixture.ledgerDir, outB)...)
	if err := cmdA.Start(); err != nil {
		t.Fatalf("start A: %v", err)
	}
	if err := cmdB.Start(); err != nil {
		t.Fatalf("start B: %v", err)
	}
	codeA := waitReleaseHelper(cmdA, outBufA, errBufA)
	codeB := waitReleaseHelper(cmdB, outBufB, errBufB)
	successes := 0
	if codeA == 0 {
		successes++
	}
	if codeB == 0 {
		successes++
	}
	if successes != 1 {
		t.Fatalf("concurrent sign successes = %d, want 1; A=%d (%s) B=%d (%s)", successes, codeA, errBufA.String(), codeB, errBufB.String())
	}
	ledgerPath, _ := signerLedgerPath(fixture.ledgerDir, releaseTestOrigin)
	ledger, err := loadSignerLedger(ledgerPath, releaseTestOrigin)
	if err != nil || len(ledger.Reservations) != 1 || ledger.Reservations[0].Sequence != "41" {
		t.Fatalf("concurrent ledger = %+v err=%v", ledger, err)
	}
	winnerHash := ledger.Reservations[0].PolicySHA256
	hashA := sha256HexString(policyA)
	hashB := sha256HexString(policyB)
	if winnerHash != hashA && winnerHash != hashB {
		t.Fatalf("reserved hash matches neither policy: %s", winnerHash)
	}
	existsA := fileExists(outA)
	existsB := fileExists(outB)
	if existsA == existsB {
		t.Fatalf("output existence A=%v B=%v, want exactly one", existsA, existsB)
	}
	if winnerHash == hashA && !existsA {
		t.Fatal("policy A reserved but its output is missing")
	}
	if winnerHash == hashB && !existsB {
		t.Fatal("policy B reserved but its output is missing")
	}
	loserPath := outB
	if winnerHash == hashB {
		loserPath = outA
	}
	if _, err := os.Stat(loserPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("loser wrote output: %v", err)
	}

	// A higher sequence still advances after concurrent same-sequence contention.
	policy42Path := writeReleasePolicyFile(t, fixture.dir, "policy-42.json",
		releaseTestPolicyBytes(releaseTestOrigin, "42", releaseTestOldEntry(), releaseTestNewEntry()))
	if code, _, stderr := runReleaseCLI(fixture.signReleaseArgs(policy42Path, certPath, fixture.releaseKeyPath, fixture.ledgerDir, filepath.Join(fixture.dir, "bundle-42.json"))...); code != 0 {
		t.Fatalf("sign 42 after concurrent contention failed: %s", stderr)
	}
	ledger, _ = loadSignerLedger(ledgerPath, releaseTestOrigin)
	if len(ledger.Reservations) != 2 || ledger.Reservations[1].Sequence != "42" {
		t.Fatalf("ledger after 42: %+v", ledger.Reservations)
	}
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func newReleaseHelperCommand(args ...string) (*exec.Cmd, *bytes.Buffer, *bytes.Buffer) {
	commandArgs := append([]string{"-test.run=^TestReleaseHelperProcess$", "--"}, args...)
	cmd := exec.Command(os.Args[0], commandArgs...)
	cmd.Env = append(os.Environ(), "GO_WANT_RELEASE_HELPER=1")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	return cmd, &stdout, &stderr
}

func waitReleaseHelper(cmd *exec.Cmd, stdout, stderr *bytes.Buffer) int {
	err := cmd.Wait()
	if err == nil {
		return 0
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		return exitErr.ExitCode()
	}
	if stderr.Len() == 0 {
		stderr.WriteString(err.Error())
	}
	return -1
}

// TestReleaseHelperProcess is the subprocess entry point for lock and
// concurrency tests. It is a no-op during normal test runs.
func TestReleaseHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_RELEASE_HELPER") != "1" {
		return
	}
	args := helperProcessArgs(os.Args)
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "helper: no arguments")
		os.Exit(2)
	}
	if args[0] == "hold-lock" {
		if len(args) != 2 {
			fmt.Fprintln(os.Stderr, "helper: hold-lock needs a path")
			os.Exit(2)
		}
		file, err := os.OpenFile(args[1], os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		fmt.Println("locked")
		_, _ = io.ReadAll(os.Stdin)
		_ = unix.Flock(int(file.Fd()), unix.LOCK_UN)
		_ = file.Close()
		os.Exit(0)
	}
	os.Exit(run(args, os.Stdout, os.Stderr))
}

func helperProcessArgs(argv []string) []string {
	for index, arg := range argv {
		if arg == "--" {
			if index+1 < len(argv) {
				return argv[index+1:]
			}
			return nil
		}
	}
	return nil
}

func TestReleaseOriginCanonicalization(t *testing.T) {
	valid := []string{
		"https://core.example",
		"https://core.example:8443",
		"http://127.0.0.1:8080",
		"https://[2001:db8::1]:8443",
		"https://[2001:db8::1]",
		"https://localhost",
	}
	for _, origin := range valid {
		if err := validateCanonicalOrigin(origin); err != nil {
			t.Errorf("valid origin %q rejected: %v", origin, err)
		}
	}
	invalid := []string{
		"",
		"core.example",
		"ftp://core.example",
		"HTTPS://core.example",
		"https://Core.example",
		"https://core.example/",
		"https://core.example/v1",
		"https://core.example.",
		"https://.core.example",
		"https://core..example",
		"https://user@core.example",
		"https://user:pass@core.example",
		"https://core.example:443",
		"http://core.example:80",
		"https://core.example:08443",
		"https://core.example:0",
		"https://core.example:65536",
		"https://core%2eexample",
		"https://core.example?x=1",
		"https://core.example#frag",
		"https://core.example:",
		"https://2001:db8::1",
		"https://[2001:DB8::1]",
		"https://[::1]:443",
		"https://[fe80::1%25eth0]",
		"https://core_example",
		"https://-core.example",
		"https://core-.example",
		"https://core.example\\path",
		" https://core.example",
		"https://core.example\n",
		"http://0x7f.1",
		"https://127.000.0.1",
		"https://foo.123",
		"https://2130706433",
		"https://0x7f000001",
		"https://127.1",
		"https://foo.0x10",
		"https://foo.0X10",
	}
	for _, origin := range invalid {
		if err := validateCanonicalOrigin(origin); err == nil {
			t.Errorf("invalid origin %q accepted", origin)
		}
	}
}

func TestReleaseStrictParsingRejectsInvalidPayloads(t *testing.T) {
	validCert := releaseCertificate{
		Version:          1,
		Purpose:          releaseCertificatePurpose,
		Service:          releaseService,
		Origin:           releaseTestOrigin,
		RootID:           "release-root-2026-01",
		KeyID:            "core-example-2026-01-a",
		ReleasePublicKey: base64.RawURLEncoding.EncodeToString(make([]byte, 32)),
		MinSequence:      "1",
		MaxSequence:      "100",
	}
	// Use a non-zero key in valid payloads.
	validCert.ReleasePublicKey = base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	validCertBytes, _ := json.Marshal(validCert)
	if _, err := parseReleaseCertificate(validCertBytes); err != nil {
		t.Fatalf("valid certificate rejected: %v", err)
	}
	certString := string(validCertBytes)
	certCases := map[string]string{
		"not-json":          `not json`,
		"array":             `[]`,
		"empty-object":      `{}`,
		"unknown-field":     strings.Replace(certString, `"version":1,`, `"version":1,"extra":true,`, 1),
		"missing-purpose":   strings.Replace(certString, `"purpose":"cottage-core-release-key-v1",`, ``, 1),
		"duplicate-version": strings.Replace(certString, `"version":1,`, `"version":1,"version":1,`, 1),
		"version-2":         strings.Replace(certString, `"version":1`, `"version":2`, 1),
		"wrong-purpose":     strings.Replace(certString, releaseCertificatePurpose, "other-purpose", 1),
		"wrong-service":     strings.Replace(certString, `"service":"core-proxy"`, `"service":"other-service"`, 1),
		"uppercase-origin":  strings.Replace(certString, `"origin":"https://core.example"`, `"origin":"https://Core.example"`, 1),
		"path-origin":       strings.Replace(certString, `"origin":"https://core.example"`, `"origin":"https://core.example/"`, 1),
		"bad-root-id":       strings.Replace(certString, `"root_id":"release-root-2026-01"`, `"root_id":"Release-Root"`, 1),
		"bad-key-id":        strings.Replace(certString, `"key_id":"core-example-2026-01-a"`, `"key_id":"Core-Key"`, 1),
		"padded-key":        strings.Replace(certString, validCert.ReleasePublicKey, validCert.ReleasePublicKey+"=", 1),
		"short-key":         strings.Replace(certString, validCert.ReleasePublicKey, base64.RawURLEncoding.EncodeToString(make([]byte, 31)), 1),
		"zero-key":          strings.Replace(certString, validCert.ReleasePublicKey, base64.RawURLEncoding.EncodeToString(make([]byte, 32)), 1),
		"leading-zero-min":  strings.Replace(certString, `"min_sequence":"1"`, `"min_sequence":"01"`, 1),
		"overflow-max":      strings.Replace(certString, `"max_sequence":"100"`, `"max_sequence":"9007199254740992"`, 1),
		"min-above-max":     strings.Replace(certString, `"min_sequence":"1"`, `"min_sequence":"101"`, 1),
		"numeric-sequence":  strings.Replace(certString, `"min_sequence":"1"`, `"min_sequence":1`, 1),
		"null-version":      strings.Replace(certString, `"version":1`, `"version":null`, 1),
	}
	for name, data := range certCases {
		if _, err := parseReleaseCertificate([]byte(data)); err == nil {
			t.Errorf("certificate case %s was accepted", name)
		}
	}

	validPolicyBytes := releaseTestPolicyBytes(releaseTestOrigin, "41", releaseTestOldEntry())
	if _, err := parseReleasePolicy(validPolicyBytes); err != nil {
		t.Fatalf("valid policy rejected: %v", err)
	}
	policyString := string(validPolicyBytes)
	entryString := `{"release_id":"core-2026-11-a","image_sha256":"` + strings.Repeat("a1", 32) +
		`","measurement":"core-release-2026-11","pcrs":{"0":"` + releaseTestOldPCRs.P0 +
		`","1":"` + releaseTestOldPCRs.P1 + `","2":"` + releaseTestOldPCRs.P2 + `"}}`
	policyCases := map[string]string{
		"not-json":             `not json`,
		"duplicate-policy-key": strings.Replace(policyString, `"version":2,`, `"version":2,"version":2,`, 1),
		"unknown-policy-field": strings.Replace(policyString, `"version":2,`, `"version":2,"extra":true,`, 1),
		"missing-entries":      strings.Replace(policyString, `,"entries":[`+entryString+`]`, ``, 1),
		"duplicate-sequence":   strings.Replace(policyString, `"sequence":"41"`, `"sequence":"41","sequence":"41"`, 1),
		"version-1":            strings.Replace(policyString, `"version":2`, `"version":1`, 1),
		"wrong-purpose":        strings.Replace(policyString, releasePolicyPurpose, "other", 1),
		"bad-origin":           strings.Replace(policyString, releaseTestOrigin, "https://core.example/", 1),
		"empty-entries":        `{"version":2,"purpose":"` + releasePolicyPurpose + `","origin":"` + releaseTestOrigin + `","sequence":"41","entries":[]}`,
		"entries-not-array":    strings.Replace(policyString, `"entries":[`, `"entries":{"x":`, 1),
		"invalid-sequence":     strings.Replace(policyString, `"sequence":"41"`, `"sequence":"041"`, 1),
		"overflow-sequence":    strings.Replace(policyString, `"sequence":"41"`, `"sequence":"9007199254740992"`, 1),
		"duplicate-entry-key":  strings.Replace(policyString, `"release_id":"core-2026-11-a"`, `"release_id":"core-2026-11-a","release_id":"core-2026-11-a"`, 1),
		"unknown-entry-field":  strings.Replace(policyString, `"release_id":"core-2026-11-a"`, `"extra":true,"release_id":"core-2026-11-a"`, 1),
		"missing-measurement":  strings.Replace(policyString, `"measurement":"core-release-2026-11",`, ``, 1),
		"bad-release-id":       strings.Replace(policyString, `"core-2026-11-a"`, `"Core-2026-11-a"`, 1),
		"bad-image-hash":       strings.Replace(policyString, strings.Repeat("a1", 32), strings.Repeat("A1", 32), 1),
		"empty-measurement":    strings.Replace(policyString, `"core-release-2026-11"`, `""`, 1),
		"long-measurement":     strings.Replace(policyString, `"core-release-2026-11"`, strings.Repeat("x", 129), 1),
		"control-measurement":  strings.Replace(policyString, `"core-release-2026-11"`, `"core\u0000release"`, 1),
		"duplicate-pcr":        strings.Replace(policyString, `"0":"`+releaseTestOldPCRs.P0+`"`, `"0":"`+releaseTestOldPCRs.P0+`","0":"`+releaseTestOldPCRs.P0+`"`, 1),
		"missing-pcr":          strings.Replace(policyString, `,"2":"`+releaseTestOldPCRs.P2+`"`, ``, 1),
		"extra-pcr":            strings.Replace(policyString, `"2":"`+releaseTestOldPCRs.P2+`"`, `"2":"`+releaseTestOldPCRs.P2+`","3":"`+releaseTestOldPCRs.P2+`"`, 1),
		"short-pcr":            strings.Replace(policyString, `"0":"`+releaseTestOldPCRs.P0+`"`, `"0":"`+releaseTestOldPCRs.P0[:94]+`"`, 1),
		"uppercase-pcr":        strings.Replace(policyString, `"0":"`+releaseTestOldPCRs.P0+`"`, `"0":"`+strings.ToUpper(strings.Repeat("ab", 48))+`"`, 1),
		"duplicate-release-id": `{"version":2,"purpose":"` + releasePolicyPurpose + `","origin":"` + releaseTestOrigin + `","sequence":"42","entries":[` + entryString + `,` + entryString + `]}`,
		"duplicate-pcr-tuple":  `{"version":2,"purpose":"` + releasePolicyPurpose + `","origin":"` + releaseTestOrigin + `","sequence":"42","entries":[` + entryString + `,` + strings.Replace(entryString, `"core-2026-11-a"`, `"core-2026-11-b"`, 1) + `]}`,
	}
	for name, data := range policyCases {
		if _, err := parseReleasePolicy([]byte(data)); err == nil {
			t.Errorf("policy case %s was accepted", name)
		}
	}

	rootKey := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	validRoots := `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `"}]}`
	if _, err := parseTrustedReleaseRoots([]byte(validRoots)); err != nil {
		t.Fatalf("valid trust roots rejected: %v", err)
	}
	rootsCases := map[string]string{
		"duplicate-root-key": `{"version":1,"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `"}]}`,
		"unknown-field":      `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `","extra":1}]}`,
		"duplicate-id":       `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `"},{"id":"release-root-2026-01","public_key":"` + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32)) + `"}]}`,
		"duplicate-key":      `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `"},{"id":"release-root-2026-02","public_key":"` + rootKey + `"}]}`,
		"empty-roots":        `{"version":1,"roots":[]}`,
		"wrong-version":      `{"version":2,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `"}]}`,
		"bad-id":             `{"version":1,"roots":[{"id":"Release-Root","public_key":"` + rootKey + `"}]}`,
		"zero-key":           `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + base64.RawURLEncoding.EncodeToString(make([]byte, 32)) + `"}]}`,
		"padded-key":         `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + rootKey + `="}]}`,
		"short-key":          `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"` + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 31)) + `"}]}`,
		"missing-roots":      `{"version":1}`,
	}
	for name, data := range rootsCases {
		if _, err := parseTrustedReleaseRoots([]byte(data)); err == nil {
			t.Errorf("trust roots case %s was accepted", name)
		}
	}

	// Certificate file wrapper rules.
	certB64 := base64.RawURLEncoding.EncodeToString(validCertBytes)
	validCertFile := `{"root_id":"release-root-2026-01","certificate":"` + certB64 + `","certificate_signature":"` + base64.RawURLEncoding.EncodeToString(make([]byte, 64)) + `"}`
	if _, _, _, err := readCertificateFile([]byte(validCertFile)); err != nil {
		t.Fatalf("valid certificate file rejected: %v", err)
	}
	fileCases := map[string]string{
		"unknown-field":   strings.Replace(validCertFile, `"root_id"`, `"extra":true,"root_id"`, 1),
		"missing-root-id": strings.Replace(validCertFile, `"root_id":"release-root-2026-01",`, ``, 1),
		"missing-sig":     strings.Replace(validCertFile, `,"certificate_signature":"`+base64.RawURLEncoding.EncodeToString(make([]byte, 64))+`"`, ``, 1),
		"padded-cert":     strings.Replace(validCertFile, certB64, certB64+"==", 1),
		"short-sig":       strings.Replace(validCertFile, base64.RawURLEncoding.EncodeToString(make([]byte, 64)), base64.RawURLEncoding.EncodeToString(make([]byte, 63)), 1),
		"root-mismatch":   strings.Replace(validCertFile, `"root_id":"release-root-2026-01"`, `"root_id":"release-root-2026-02"`, 1),
		"duplicate-key":   strings.Replace(validCertFile, `"root_id"`, `"root_id":"release-root-2026-01","root_id"`, 1),
	}
	for name, data := range fileCases {
		if _, _, _, err := readCertificateFile([]byte(data)); err == nil {
			t.Errorf("certificate file case %s was accepted", name)
		}
	}
}
