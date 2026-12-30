package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"unicode/utf8"
)

var (
	measurementVersion = 1
	keyIDPattern       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	sourceRevisionPat  = regexp.MustCompile(`^[0-9a-f]{7,64}$`)
	imageSHA256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	pcrPattern         = regexp.MustCompile(`^[0-9a-f]{96}$`)
	sha256HexPattern   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	// ociImagePattern validates the manifest field format only. A digest string
	// cannot identify which image it belongs to; release core-image binding is
	// enforced by scripts/verify-release-images.sh.
	ociImagePattern  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	sourceTagPattern = regexp.MustCompile(`^core-proxy-v[0-9][0-9A-Za-z.+-]*$`)
	lockfilePathPat  = regexp.MustCompile(`^[A-Za-z0-9_+-][A-Za-z0-9._+-]*(/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*$`)
)

type manifest struct {
	Version        int
	Measurement    string
	Placeholder    bool
	SourceRevision *string
	ImageSHA256    *string
	SourceTag      *string
	OCIImageDigest *string
	BuildRecipeSHA *string
	LockfileHashes map[string]string
	PCRs           map[string]string
}

func parseManifest(data []byte) (*manifest, error) {
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("manifest: %w", err)
	}
	allowed := map[string]bool{
		"version":             true,
		"measurement":         true,
		"placeholder":         true,
		"source_revision":     true,
		"image_sha256":        true,
		"oci_image_digest":    true,
		"source_tag":          true,
		"build_recipe_sha256": true,
		"lockfile_hashes":     true,
		"pcrs":                true,
	}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("manifest: unknown field %q", key)
		}
	}
	for _, key := range []string{"version", "measurement", "placeholder", "pcrs"} {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("manifest: missing required field %q", key)
		}
	}
	var parsed manifest
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return nil, fmt.Errorf("manifest.version: %w", err)
	}
	if err := decodeStrict(raw["measurement"], &parsed.Measurement); err != nil {
		return nil, fmt.Errorf("manifest.measurement: %w", err)
	}
	if err := decodeStrict(raw["placeholder"], &parsed.Placeholder); err != nil {
		return nil, fmt.Errorf("manifest.placeholder: %w", err)
	}
	if value, ok := raw["source_revision"]; ok {
		var revision string
		if err := decodeString(value, &revision); err != nil {
			return nil, fmt.Errorf("manifest.source_revision: %w", err)
		}
		parsed.SourceRevision = &revision
	}
	if value, ok := raw["image_sha256"]; ok {
		var image string
		if err := decodeString(value, &image); err != nil {
			return nil, fmt.Errorf("manifest.image_sha256: %w", err)
		}
		parsed.ImageSHA256 = &image
	}
	for key, target := range map[string]**string{
		"oci_image_digest":    &parsed.OCIImageDigest,
		"source_tag":          &parsed.SourceTag,
		"build_recipe_sha256": &parsed.BuildRecipeSHA,
	} {
		if value, ok := raw[key]; ok {
			var decoded string
			if err := decodeString(value, &decoded); err != nil {
				return nil, fmt.Errorf("manifest.%s: %w", key, err)
			}
			*target = &decoded
		}
	}
	if value, ok := raw["lockfile_hashes"]; ok {
		lockfiles, err := decodeStringObject(value)
		if err != nil {
			return nil, fmt.Errorf("manifest.lockfile_hashes: %w", err)
		}
		parsed.LockfileHashes = lockfiles
	}
	pcrs, err := decodeStringObject(raw["pcrs"])
	if err != nil {
		return nil, fmt.Errorf("manifest.pcrs: %w", err)
	}
	parsed.PCRs = pcrs
	return &parsed, nil
}

func validateManifest(parsed *manifest) error {
	if parsed.Version != measurementVersion {
		return fmt.Errorf("manifest.version must be %d", measurementVersion)
	}
	if parsed.Measurement == "" || utf8.RuneCountInString(parsed.Measurement) > 128 {
		return fmt.Errorf("manifest.measurement must be 1..128 characters")
	}
	for index, digest := range parsed.PCRs {
		if index != "0" && index != "1" && index != "2" {
			return fmt.Errorf("manifest.pcrs has unexpected index %q", index)
		}
		if !pcrPattern.MatchString(digest) {
			return fmt.Errorf("manifest.pcrs[%q] must be 96 lowercase hex characters", index)
		}
	}
	if parsed.SourceRevision != nil && !sourceRevisionPat.MatchString(*parsed.SourceRevision) {
		return fmt.Errorf("manifest.source_revision must be 7..64 lowercase hex characters")
	}
	if parsed.ImageSHA256 != nil && !imageSHA256Pattern.MatchString(*parsed.ImageSHA256) {
		return fmt.Errorf("manifest.image_sha256 must be 64 lowercase hex characters")
	}
	if parsed.OCIImageDigest != nil && !ociImagePattern.MatchString(*parsed.OCIImageDigest) {
		return fmt.Errorf("manifest.oci_image_digest must be sha256: followed by 64 lowercase hex characters")
	}
	if parsed.SourceTag != nil && !sourceTagPattern.MatchString(*parsed.SourceTag) {
		return fmt.Errorf("manifest.source_tag must match core-proxy-v<version>")
	}
	if parsed.BuildRecipeSHA != nil && !sha256HexPattern.MatchString(*parsed.BuildRecipeSHA) {
		return fmt.Errorf("manifest.build_recipe_sha256 must be 64 lowercase hex characters")
	}
	for path, digest := range parsed.LockfileHashes {
		if !lockfilePathPat.MatchString(path) {
			return fmt.Errorf("manifest.lockfile_hashes has invalid path %q", path)
		}
		if !sha256HexPattern.MatchString(digest) {
			return fmt.Errorf("manifest.lockfile_hashes[%q] must be 64 lowercase hex characters", path)
		}
	}
	if parsed.Placeholder {
		return nil
	}
	if parsed.SourceRevision == nil {
		return fmt.Errorf("manifest.source_revision is required for a release manifest")
	}
	if parsed.ImageSHA256 == nil {
		return fmt.Errorf("manifest.image_sha256 is required for a release manifest")
	}
	if parsed.OCIImageDigest == nil {
		return fmt.Errorf("manifest.oci_image_digest is required for a release manifest")
	}
	if parsed.SourceTag == nil {
		return fmt.Errorf("manifest.source_tag is required for a release manifest")
	}
	if parsed.BuildRecipeSHA == nil {
		return fmt.Errorf("manifest.build_recipe_sha256 is required for a release manifest")
	}
	if len(parsed.LockfileHashes) == 0 {
		return fmt.Errorf("manifest.lockfile_hashes is required for a release manifest")
	}
	for _, index := range []string{"0", "1", "2"} {
		if _, ok := parsed.PCRs[index]; !ok {
			return fmt.Errorf("manifest.pcrs[%q] is required for a release manifest", index)
		}
	}
	if len(parsed.PCRs) != 3 {
		return fmt.Errorf("manifest.pcrs must contain only indices 0, 1, and 2")
	}
	return nil
}

func decodeObject(data []byte) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("must be a JSON object")
	}
	if err := rejectDuplicateJSONKeys(trimmed); err != nil {
		return nil, err
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return nil, fmt.Errorf("invalid JSON")
	}
	if raw == nil {
		return nil, fmt.Errorf("must be a JSON object")
	}
	return raw, nil
}

func decodeStrict(data json.RawMessage, target any) error {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return fmt.Errorf("must not be null")
	}
	return json.Unmarshal(data, target)
}

func decodeString(data json.RawMessage, target *string) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return fmt.Errorf("must be a string")
	}
	return json.Unmarshal(trimmed, target)
}

func decodeStringObject(data json.RawMessage) (map[string]string, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("must be an object")
	}
	if err := rejectDuplicateJSONKeys(trimmed); err != nil {
		return nil, err
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return nil, fmt.Errorf("invalid object")
	}
	if raw == nil {
		return nil, fmt.Errorf("must be an object")
	}
	out := make(map[string]string, len(raw))
	for key, value := range raw {
		var decoded string
		if err := decodeString(value, &decoded); err != nil {
			return nil, fmt.Errorf("[%q] %w", key, err)
		}
		out[key] = decoded
	}
	return out, nil
}
