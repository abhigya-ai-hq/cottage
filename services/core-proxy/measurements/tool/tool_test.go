package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func releaseManifest() []byte {
	pcrs := strings.Repeat("ab", 48)
	return []byte(`{
  "version": 1,
  "measurement": "release-2026-01",
  "placeholder": false,
  "source_revision": "0123456789abcdef0123456789abcdef01234567",
  "image_sha256": "` + strings.Repeat("cd", 32) + `",
  "oci_image_digest": "sha256:` + strings.Repeat("ef", 32) + `",
  "source_tag": "core-proxy-v0.1.0",
  "build_recipe_sha256": "` + strings.Repeat("12", 32) + `",
  "lockfile_hashes": {
    "bun.lock": "` + strings.Repeat("34", 32) + `",
    "services/core-proxy/go.sum": "` + strings.Repeat("56", 32) + `"
  },
  "pcrs": {
    "0": "` + pcrs + `",
    "1": "` + pcrs + `",
    "2": "` + pcrs + `"
  }
}
`)
}

func placeholderManifest() []byte {
	return []byte("{\n  \"version\": 1,\n  \"measurement\": \"unreleased-placeholder\",\n  \"placeholder\": true,\n  \"pcrs\": {}\n}\n")
}

func testKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey, []byte) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	seed := private.Seed()
	return public, private, seed
}

func writeFile(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	return path
}

func expectRefused(t *testing.T, label string, err error) {
	t.Helper()
	if err == nil {
		t.Errorf("%s: expected refusal, got acceptance", label)
	}
}

func TestValidatePlaceholderAndReleaseManifests(t *testing.T) {
	parsed, err := parseManifest(placeholderManifest())
	if err != nil {
		t.Fatalf("placeholder parse: %v", err)
	}
	if err := validateManifest(parsed); err != nil {
		t.Fatalf("placeholder validate: %v", err)
	}
	repository, err := os.ReadFile(filepath.Join("..", "nitro-manifest.json"))
	if err != nil {
		t.Fatalf("read repository placeholder: %v", err)
	}
	if bytes.Equal(repository, nil) {
		t.Fatal("repository placeholder is empty")
	}
	repoParsed, err := parseManifest(repository)
	if err != nil || validateManifest(repoParsed) != nil || !repoParsed.Placeholder {
		t.Fatalf("repository placeholder must validate: %v", err)
	}

	parsed, err = parseManifest(releaseManifest())
	if err != nil {
		t.Fatalf("release parse: %v", err)
	}
	if err := validateManifest(parsed); err != nil {
		t.Fatalf("release validate: %v", err)
	}
}

// The tool validates oci_image_digest format only; it cannot identify which
// image a digest belongs to. Release image binding is checked separately by
// scripts/verify-release-images.sh.
func TestValidateRejectsInvalidPayloads(t *testing.T) {
	base := string(releaseManifest())
	pcr := strings.Repeat("ab", 48)
	source := "0123456789abcdef0123456789abcdef01234567"
	image := strings.Repeat("cd", 32)
	cases := map[string]string{
		"not json":             `not json`,
		"array":                `[]`,
		"empty object":         `{}`,
		"unknown field":        strings.Replace(base, `"version": 1,`, `"version": 1, "extra": true,`, 1),
		"wrong version":        strings.Replace(base, `"version": 1`, `"version": 2`, 1),
		"empty measurement":    strings.Replace(base, `"release-2026-01"`, `""`, 1),
		"long measurement":     strings.Replace(base, `"release-2026-01"`, strings.Repeat("x", 129), 1),
		"missing placeholder":  strings.Replace(base, `"placeholder": false,`, ``, 1),
		"missing source":       strings.Replace(base, `"source_revision": "`+source+`",`, ``, 1),
		"short source":         strings.Replace(base, source, `abcdef`, 1),
		"uppercase source":     strings.Replace(base, source, strings.ToUpper(source), 1),
		"missing image":        strings.Replace(base, `"image_sha256": "`+image+`",`, ``, 1),
		"short image":          strings.Replace(base, image, image[:62], 1),
		"bad image hex":        strings.Replace(base, image, strings.Repeat("zz", 32), 1),
		"missing oci digest":   strings.Replace(base, `"oci_image_digest": "sha256:`+strings.Repeat("ef", 32)+`",`, ``, 1),
		"oci digest no prefix": strings.Replace(base, `"oci_image_digest": "sha256:`, `"oci_image_digest": "`, 1),
		"uppercase oci digest": strings.Replace(base, `"oci_image_digest": "sha256:`+strings.Repeat("ef", 32), `"oci_image_digest": "sha256:`+strings.Repeat("EF", 32), 1),
		"short oci digest":     strings.Replace(base, strings.Repeat("ef", 32), strings.Repeat("ef", 31), 1),
		"missing source tag":   strings.Replace(base, `"source_tag": "core-proxy-v0.1.0",`, ``, 1),
		"bad source tag":       strings.Replace(base, `"source_tag": "core-proxy-v0.1.0"`, `"source_tag": "v0.1.0"`, 1),
		"missing recipe hash":  strings.Replace(base, `"build_recipe_sha256": "`+strings.Repeat("12", 32)+`",`, ``, 1),
		"short recipe hash":    strings.Replace(base, strings.Repeat("12", 32), strings.Repeat("12", 31), 1),
		"uppercase recipe":     strings.Replace(base, strings.Repeat("12", 32), strings.Repeat("AB", 32), 1),
		"missing lockfiles":    strings.Replace(base, `"lockfile_hashes": {`+"\n"+`    "bun.lock": "`+strings.Repeat("34", 32)+`",`+"\n"+`    "services/core-proxy/go.sum": "`+strings.Repeat("56", 32)+`"`+"\n"+`  },`+"\n", ``, 1),
		"empty lockfiles":      strings.Replace(base, `"lockfile_hashes": {`+"\n"+`    "bun.lock": "`+strings.Repeat("34", 32)+`",`+"\n"+`    "services/core-proxy/go.sum": "`+strings.Repeat("56", 32)+`"`+"\n"+`  }`, `"lockfile_hashes": {}`, 1),
		"bad lockfile path":    strings.Replace(base, `"bun.lock"`, `"../bun.lock"`, 1),
		"absolute lockfile":    strings.Replace(base, `"bun.lock"`, `"/bun.lock"`, 1),
		"dotdir lockfile":      strings.Replace(base, `"bun.lock"`, `"a/../bun.lock"`, 1),
		"bad lockfile digest":  strings.Replace(base, strings.Repeat("34", 32), strings.Repeat("3", 63), 1),
		"duplicate lockfile":   strings.Replace(base, `"bun.lock": "`+strings.Repeat("34", 32)+`",`, `"bun.lock": "`+strings.Repeat("34", 32)+`", "bun.lock": "`+strings.Repeat("34", 32)+`",`, 1),
		"missing pcr 2":        strings.Replace(base, `"2": "`+pcr+`"`, `"9": "`+pcr+`"`, 1),
		"extra pcr":            strings.Replace(base, `"2": "`+pcr+`"`, `"2": "`+pcr+`", "3": "`+pcr+`"`, 1),
		"short pcr":            strings.Replace(base, `"0": "`+pcr+`"`, `"0": "`+pcr[:94]+`"`, 1),
		"uppercase pcr":        strings.Replace(base, `"0": "`+pcr+`"`, `"0": "`+strings.ToUpper(pcr)+`"`, 1),
		"pcrs array":           strings.Replace(base, `"pcrs": {`, `"pcrs": [`, 1),
		"placeholder bad pcr":  strings.Replace(string(placeholderManifest()), `"pcrs": {}`, `"pcrs": {"0": "00"}`, 1),
		"duplicate top-level version": strings.Replace(base,
			`"version": 1,`, `"version": 1, "version": 1,`, 1),
		"duplicate top-level measurement": strings.Replace(base,
			`"measurement": "release-2026-01",`,
			`"measurement": "release-2026-01", "measurement": "release-2026-01",`, 1),
		"duplicate nested pcr": strings.Replace(base,
			`"2": "`+pcr+`"`, `"2": "`+pcr+`", "2": "`+pcr+`"`, 1),
		"duplicate nested pcr with earlier value": strings.Replace(base,
			`"0": "`+pcr+`"`, `"0": "`+pcr+`", "0": "`+strings.Repeat("00", 48)+`"`, 1),
	}
	for name, data := range cases {
		parsed, err := parseManifest([]byte(data))
		if err == nil {
			err = validateManifest(parsed)
		}
		expectRefused(t, name, err)
	}
}

func TestSignVerifyRoundTripAndKeyEncodings(t *testing.T) {
	dir := t.TempDir()
	manifestBytes := releaseManifest()
	manifestPath := writeFile(t, dir, "manifest.json", manifestBytes)
	_, _, seed := testKey(t)

	seedFiles := map[string][]byte{
		"raw":    seed,
		"std":    []byte(base64.StdEncoding.EncodeToString(seed) + "\n"),
		"stdraw": []byte(base64.RawStdEncoding.EncodeToString(seed)),
		"url":    []byte(base64.URLEncoding.EncodeToString(seed)),
		"urlraw": []byte(base64.RawURLEncoding.EncodeToString(seed)),
	}
	for name, content := range seedFiles {
		t.Run("seed-"+name, func(t *testing.T) {
			keyDir := t.TempDir()
			keyFile := writeFile(t, keyDir, "seed", content)
			t.Setenv("COTTAGE_RELEASE_SIGNING_KEY_FILE", keyFile)
			out := filepath.Join(keyDir, "manifest.sig.json")
			var stdout, stderr bytes.Buffer
			if code := run([]string{"validate", "--manifest", manifestPath}, &stdout, &stderr); code != 0 {
				t.Fatalf("validate failed: %s", stderr.String())
			}
			stdout.Reset()
			stderr.Reset()
			if code := run([]string{"sign", "--manifest", manifestPath, "--out", out, "--key-id", "release-2026-01"}, &stdout, &stderr); code != 0 {
				t.Fatalf("sign failed: %s", stderr.String())
			}
			if strings.Contains(stdout.String()+stderr.String(), hex.EncodeToString(seed)) ||
				strings.Contains(stdout.String()+stderr.String(), base64.StdEncoding.EncodeToString(seed)) {
				t.Fatal("sign output leaked key material")
			}
			// Recover public key from the seed to verify.
			private := ed25519.NewKeyFromSeed(seed)
			public := private.Public().(ed25519.PublicKey)
			publicFile := writeFile(t, keyDir, "release.pub", []byte(base64.StdEncoding.EncodeToString(public)))
			stdout.Reset()
			stderr.Reset()
			if code := run([]string{"verify", "--manifest", manifestPath, "--signature", out, "--public-key-file", publicFile}, &stdout, &stderr); code != 0 {
				t.Fatalf("verify failed: %s", stderr.String())
			}
			if !strings.Contains(stdout.String(), "verified") {
				t.Fatalf("unexpected verify output: %s", stdout.String())
			}
		})
	}
}

func TestSignRejectsBadKeysAndPlaceholder(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeFile(t, dir, "manifest.json", releaseManifest())
	placeholderPath := writeFile(t, dir, "placeholder.json", placeholderManifest())
	_, _, seed := testKey(t)
	out := filepath.Join(dir, "out.sig.json")

	// Direct run calls return exit code 1; assert on non-zero.
	runExpectFailure := func(label string, args []string) {
		t.Helper()
		var stdout, stderr bytes.Buffer
		if code := run(args, &stdout, &stderr); code == 0 {
			t.Errorf("%s: expected failure", label)
		}
	}
	t.Setenv("COTTAGE_RELEASE_SIGNING_KEY_FILE", "")
	runExpectFailure("missing key env", []string{"sign", "--manifest", manifestPath, "--out", out, "--key-id", "release-2026-01"})

	badSeeds := map[string][]byte{
		"empty":    {},
		"short":    seed[:31],
		"long":     append(append([]byte{}, seed...), 1),
		"hex":      []byte(hex.EncodeToString(seed)),
		"zero":     make([]byte, 32),
		"wronglen": []byte(base64.StdEncoding.EncodeToString(seed[:16])),
	}
	for name, content := range badSeeds {
		keyFile := writeFile(t, dir, "seed-"+name, content)
		t.Setenv("COTTAGE_RELEASE_SIGNING_KEY_FILE", keyFile)
		runExpectFailure("seed "+name, []string{"sign", "--manifest", manifestPath, "--out", out, "--key-id", "release-2026-01"})
	}

	keyFile := writeFile(t, dir, "seed", seed)
	t.Setenv("COTTAGE_RELEASE_SIGNING_KEY_FILE", keyFile)
	runExpectFailure("placeholder", []string{"sign", "--manifest", placeholderPath, "--out", out, "--key-id", "release-2026-01"})
	runExpectFailure("bad key id", []string{"sign", "--manifest", manifestPath, "--out", out, "--key-id", "-bad"})
}

func TestVerifyRejectsTamperWrongKeyAndPlaceholder(t *testing.T) {
	dir := t.TempDir()
	manifestBytes := releaseManifest()
	manifestPath := writeFile(t, dir, "manifest.json", manifestBytes)
	public, _, seed := testKey(t)
	publicPath := writeFile(t, dir, "release.pub", []byte(base64.StdEncoding.EncodeToString(public)))

	signature, err := signManifest(manifestBytes, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	signaturePath := writeFile(t, dir, "manifest.sig.json", mustJSON(t, signature))

	var stdout, stderr bytes.Buffer
	if code := run([]string{"verify", "--manifest", manifestPath, "--signature", signaturePath, "--public-key-file", publicPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("valid verify failed: %s", stderr.String())
	}

	tampered := append(append([]byte{}, manifestBytes...), ' ')
	tamperedPath := writeFile(t, dir, "tampered.json", tampered)
	if code := run([]string{"verify", "--manifest", tamperedPath, "--signature", signaturePath, "--public-key-file", publicPath}, &bytes.Buffer{}, &bytes.Buffer{}); code == 0 {
		t.Fatal("tampered manifest accepted")
	}

	otherPublic, _, _ := testKey(t)
	otherPath := writeFile(t, dir, "other.pub", []byte(base64.StdEncoding.EncodeToString(otherPublic)))
	if code := run([]string{"verify", "--manifest", manifestPath, "--signature", signaturePath, "--public-key-file", otherPath}, &bytes.Buffer{}, &bytes.Buffer{}); code == 0 {
		t.Fatal("wrong public key accepted")
	}

	// A validly signed placeholder must still be refused.
	placeholder := placeholderManifest()
	placeholderPath := writeFile(t, dir, "placeholder.json", placeholder)
	placeholderSig, err := signManifest(placeholder, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign placeholder: %v", err)
	}
	placeholderSigPath := writeFile(t, dir, "placeholder.sig.json", mustJSON(t, placeholderSig))
	if code := run([]string{"verify", "--manifest", placeholderPath, "--signature", placeholderSigPath, "--public-key-file", publicPath}, &bytes.Buffer{}, &bytes.Buffer{}); code == 0 {
		t.Fatal("validly signed placeholder accepted")
	}
}

func TestVerifyRejectsMalformedSignaturesAndKeys(t *testing.T) {
	manifestBytes := releaseManifest()
	public, _, seed := testKey(t)
	publicBytes := []byte(public)

	signature, err := signManifest(manifestBytes, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	validSigBytes := mustJSON(t, signature)

	mutate := func(update func(*manifestSignature)) []byte {
		copySig := *signature
		update(&copySig)
		return mustJSON(t, &copySig)
	}
	cases := map[string][]byte{
		"not json":      []byte("not json"),
		"unknown field": []byte(strings.Replace(string(validSigBytes), `"version"`, `"extra": true, "version"`, 1)),
		"wrong version": mutate(func(s *manifestSignature) { s.Version = 2 }),
		"algorithm":     mutate(func(s *manifestSignature) { s.Algorithm = "rsa" }),
		"key id empty":  mutate(func(s *manifestSignature) { s.KeyID = "" }),
		"key id dash":   mutate(func(s *manifestSignature) { s.KeyID = "-bad" }),
		"key id long":   mutate(func(s *manifestSignature) { s.KeyID = strings.Repeat("a", 65) }),
		"hash uppercase": mutate(func(s *manifestSignature) {
			s.ManifestSHA256 = strings.ToUpper(s.ManifestSHA256)
		}),
		"hash missing": mutate(func(s *manifestSignature) { s.ManifestSHA256 = strings.Repeat("0", 64) }),
		"bad base64":   mutate(func(s *manifestSignature) { s.Signature = "!!!" }),
		"unpadded": mutate(func(s *manifestSignature) {
			s.Signature = strings.TrimRight(s.Signature, "=")
		}),
		"short sig": mutate(func(s *manifestSignature) {
			s.Signature = base64.StdEncoding.EncodeToString(make([]byte, 63))
		}),
		"duplicate algorithm": []byte(strings.Replace(
			string(validSigBytes),
			`"algorithm":"ed25519"`,
			`"algorithm":"ed25519","algorithm":"ed25519"`, 1)),
		"duplicate version": []byte(strings.Replace(
			string(validSigBytes),
			`"version":1`,
			`"version":1,"version":1`, 1)),
	}
	for name, data := range cases {
		err := verifySignedManifest(manifestBytes, data, publicBytes)
		expectRefused(t, name, err)
		if strings.Contains(name, "duplicate") && (err == nil || !strings.Contains(err.Error(), "duplicate")) {
			t.Errorf("%s: expected duplicate-key error, got %v", name, err)
		}
	}

	// A signed manifest with a duplicate top-level key or duplicate nested PCR
	// key is rejected by the payload parser even though the signature bytes match.
	duplicateManifest := bytes.Replace(manifestBytes,
		[]byte(`"version": 1,`), []byte(`"version": 1, "version": 1,`), 1)
	duplicateSig, err := signManifest(duplicateManifest, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign duplicate manifest: %v", err)
	}
	expectRefused(t, "duplicate manifest top-level key",
		verifySignedManifest(duplicateManifest, mustJSON(t, duplicateSig), publicBytes))

	pcr := strings.Repeat("ab", 48)
	nestedDuplicate := bytes.Replace(manifestBytes,
		[]byte(`"2": "`+pcr+`"`), []byte(`"2": "`+pcr+`", "2": "`+pcr+`"`), 1)
	nestedSig, err := signManifest(nestedDuplicate, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign nested duplicate manifest: %v", err)
	}
	expectRefused(t, "duplicate manifest nested pcr key",
		verifySignedManifest(nestedDuplicate, mustJSON(t, nestedSig), publicBytes))

	// The recursive scanner also rejects duplicates inside nested objects and
	// arrays, including sidecar input that would otherwise fail field checks.
	expectRefused(t, "nested duplicate object",
		rejectDuplicateJSONKeys([]byte(`{"outer":{"inner":1,"inner":2}}`)))
	expectRefused(t, "nested duplicate in array",
		rejectDuplicateJSONKeys([]byte(`[{"outer":[{"key":1,"key":2}]}]`)))
	if err := rejectDuplicateJSONKeys([]byte(`{"outer":{"inner":1},"list":[1,{"ok":true}]}`)); err != nil {
		t.Fatalf("distinct nested keys refused: %v", err)
	}

	// Missing required signature field.
	var raw map[string]any
	if err := json.Unmarshal(validSigBytes, &raw); err != nil {
		t.Fatalf("unmarshal signature: %v", err)
	}
	delete(raw, "signature")
	missing, _ := json.Marshal(raw)
	expectRefused(t, "missing signature field", verifySignedManifest(manifestBytes, missing, publicBytes))

	validSigBytes = mustJSON(t, signature)
	for name, key := range map[string][]byte{
		"empty": {},
		"short": publicBytes[:31],
		"long":  append(append([]byte{}, publicBytes...), 0),
		"zero":  make([]byte, 32),
	} {
		expectRefused(t, "public key "+name, verifySignedManifest(manifestBytes, validSigBytes, key))
	}
}

func TestDecodeKey32(t *testing.T) {
	key, _, seed := testKey(t)
	seed = append([]byte{}, seed...)
	_ = key
	for name, data := range map[string][]byte{
		"raw":  seed,
		"std":  []byte(base64.StdEncoding.EncodeToString(seed)),
		"url":  []byte(base64.RawURLEncoding.EncodeToString(seed)),
		"text": []byte(" \n" + base64.StdEncoding.EncodeToString(seed) + "\n"),
	} {
		decoded, err := decodeKey32(data)
		if err != nil || !bytes.Equal(decoded, seed) {
			t.Errorf("decodeKey32(%s): decoded=%v err=%v", name, decoded, err)
		}
	}
	for name, data := range map[string][]byte{
		"empty":    {},
		"short":    seed[:31],
		"long":     append(append([]byte{}, seed...), 1),
		"hex":      []byte(hex.EncodeToString(seed)),
		"zero":     make([]byte, 32),
		"b64short": []byte(base64.StdEncoding.EncodeToString(seed[:16])),
	} {
		expectRefused(t, "decodeKey32 "+name, func() error {
			_, err := decodeKey32(data)
			return err
		}())
	}
}

func mustJSON(t *testing.T, signature *manifestSignature) []byte {
	t.Helper()
	data, err := json.Marshal(signature)
	if err != nil {
		t.Fatalf("marshal signature: %v", err)
	}
	return data
}

func TestSignatureDigestBindsExactBytes(t *testing.T) {
	manifestBytes := releaseManifest()
	_, _, seed := testKey(t)
	signature, err := signManifest(manifestBytes, seed, "release-2026-01")
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	digest := sha256.Sum256(manifestBytes)
	if signature.ManifestSHA256 != hex.EncodeToString(digest[:]) {
		t.Fatal("manifest_sha256 does not match exact manifest bytes")
	}
	if !strings.HasSuffix(signature.Signature, "==") || len(signature.Signature) != 88 {
		t.Fatalf("signature is not standard padded base64 of 64 bytes: %q", signature.Signature)
	}
}

func TestInspectManifestOutputsStableFields(t *testing.T) {
	dir := t.TempDir()
	releasePath := writeFile(t, dir, "release.json", releaseManifest())
	var stdout, stderr bytes.Buffer
	if code := run([]string{"inspect", "--manifest", releasePath}, &stdout, &stderr); code != 0 {
		t.Fatalf("inspect release failed: %s", stderr.String())
	}
	want := strings.Join([]string{
		"placeholder=false",
		"measurement=release-2026-01",
		"source_revision=0123456789abcdef0123456789abcdef01234567",
		"image_sha256=" + strings.Repeat("cd", 32),
		"oci_image_digest=sha256:" + strings.Repeat("ef", 32),
		"source_tag=core-proxy-v0.1.0",
		"build_recipe_sha256=" + strings.Repeat("12", 32),
		"lockfile_count=2",
		"",
	}, "\n")
	if stdout.String() != want {
		t.Fatalf("inspect output mismatch:\ngot:\n%s\nwant:\n%s", stdout.String(), want)
	}

	placeholderPath := writeFile(t, dir, "placeholder.json", placeholderManifest())
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inspect", "--manifest", placeholderPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("inspect placeholder failed: %s", stderr.String())
	}
	if stdout.String() != "placeholder=true\nmeasurement=unreleased-placeholder\nlockfile_count=0\n" {
		t.Fatalf("unexpected placeholder inspect output: %q", stdout.String())
	}

	badCases := map[string][]byte{
		"invalid":   []byte(`not json`),
		"duplicate": []byte(strings.Replace(string(releaseManifest()), `"version": 1,`, `"version": 1, "version": 1,`, 1)),
		"unknown":   []byte(strings.Replace(string(releaseManifest()), `"version": 1,`, `"version": 1, "extra": true,`, 1)),
	}
	for name, data := range badCases {
		path := writeFile(t, dir, name+".json", data)
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"inspect", "--manifest", path}, &stdout, &stderr); code == 0 {
			t.Errorf("inspect %s should fail", name)
		}
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inspect"}, &stdout, &stderr); code == 0 {
		t.Error("inspect without --manifest should fail")
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inspect", "--manifest", filepath.Join(dir, "missing.json")}, &stdout, &stderr); code == 0 {
		t.Error("inspect missing file should fail")
	}
}

func TestKeyToHexAcceptsDocumentedEncodingsAndRejectsInvalid(t *testing.T) {
	dir := t.TempDir()
	public, _, _ := testKey(t)
	want := hex.EncodeToString(public)
	valid := map[string][]byte{
		"raw":    public,
		"std":    []byte(base64.StdEncoding.EncodeToString(public) + "\n"),
		"stdraw": []byte(base64.RawStdEncoding.EncodeToString(public)),
		"url":    []byte(base64.URLEncoding.EncodeToString(public)),
		"urlraw": []byte(base64.RawURLEncoding.EncodeToString(public)),
		"hex":    []byte(want + "\n"),
	}
	for name, data := range valid {
		t.Run("valid-"+name, func(t *testing.T) {
			path := writeFile(t, dir, "pub-"+name, data)
			var stdout, stderr bytes.Buffer
			if code := run([]string{"key-to-hex", "--public-key-file", path}, &stdout, &stderr); code != 0 {
				t.Fatalf("key-to-hex failed: %s", stderr.String())
			}
			if stdout.String() != want+"\n" {
				t.Fatalf("key-to-hex output = %q, want %q", stdout.String(), want+"\n")
			}
		})
	}

	zero := make([]byte, 32)
	invalid := map[string][]byte{
		"zero-raw":   zero,
		"zero-std":   []byte(base64.StdEncoding.EncodeToString(zero)),
		"zero-hex":   []byte(strings.Repeat("0", 64)),
		"upper-hex":  []byte(strings.ToUpper(hex.EncodeToString(public))),
		"short-hex":  []byte(hex.EncodeToString(public)[:62]),
		"short-raw":  public[:31],
		"long-raw":   append(append([]byte(nil), public...), 0),
		"not-base64": []byte("not a key!"),
		"empty":      {},
	}
	for name, data := range invalid {
		t.Run("invalid-"+name, func(t *testing.T) {
			path := writeFile(t, dir, "bad-"+name, data)
			var stdout, stderr bytes.Buffer
			if code := run([]string{"key-to-hex", "--public-key-file", path}, &stdout, &stderr); code == 0 {
				t.Fatalf("key-to-hex accepted %s", name)
			}
		})
	}
	var stdout, stderr bytes.Buffer
	if code := run([]string{"key-to-hex"}, &stdout, &stderr); code == 0 {
		t.Error("key-to-hex without path should fail")
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"key-to-hex", "--public-key-file", filepath.Join(dir, "missing")}, &stdout, &stderr); code == 0 {
		t.Error("key-to-hex missing file should fail")
	}
}
