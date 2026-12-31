package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/netip"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	releaseCertificatePurpose = "cottage-core-release-key-v1"
	releasePolicyPurpose      = "cottage-core-release-policy-v1"
	releaseService            = "core-proxy"
	releaseCertificatePrefix  = releaseCertificatePurpose + "\x00"
	releasePolicyPrefix       = releasePolicyPurpose + "\x00"
	maxReleaseSequence        = uint64(9007199254740991)
	maxReleaseBundleBytes     = 16384
)

var (
	releaseIdentifierPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	releasePCRPattern        = regexp.MustCompile(`^[0-9a-f]{96}$`)
	releaseDNSLabelPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
)

func utf8Valid(data []byte) bool { return utf8.Valid(data) }

func parseCanonicalSequence(value string) (uint64, error) {
	if value == "" {
		return 0, fmt.Errorf("sequence must not be empty")
	}
	if len(value) > 16 || value[0] == '0' {
		return 0, fmt.Errorf("sequence must be canonical decimal without leading zeros")
	}
	for i := 0; i < len(value); i++ {
		if value[i] < '0' || value[i] > '9' {
			return 0, fmt.Errorf("sequence must contain only decimal digits")
		}
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil || parsed < 1 || parsed > maxReleaseSequence {
		return 0, fmt.Errorf("sequence must be between 1 and %d", maxReleaseSequence)
	}
	return parsed, nil
}

func validateReleaseIdentifier(value, label string) error {
	if !releaseIdentifierPattern.MatchString(value) {
		return fmt.Errorf("%s must match %s", label, releaseIdentifierPattern.String())
	}
	return nil
}

func decodeCanonicalBase64URL(value string, expectedLength int, label string) ([]byte, error) {
	if value == "" {
		return nil, fmt.Errorf("%s must not be empty", label)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return nil, fmt.Errorf("%s must be canonical unpadded base64url", label)
	}
	if base64.RawURLEncoding.EncodeToString(decoded) != value {
		return nil, fmt.Errorf("%s is not canonical unpadded base64url", label)
	}
	if expectedLength > 0 && len(decoded) != expectedLength {
		return nil, fmt.Errorf("%s must decode to %d bytes", label, expectedLength)
	}
	return decoded, nil
}

func decodeCanonicalReleasePublicKey(value, label string) ([]byte, error) {
	key, err := decodeCanonicalBase64URL(value, ed25519.PublicKeySize, label)
	if err != nil {
		return nil, err
	}
	if allZero(key) {
		return nil, fmt.Errorf("%s must not be all zero", label)
	}
	return key, nil
}

func validateCanonicalOrigin(origin string) error {
	if origin == "" {
		return fmt.Errorf("origin must not be empty")
	}
	for i := 0; i < len(origin); i++ {
		ch := origin[i]
		if ch < 0x21 || ch > 0x7e {
			return fmt.Errorf("origin must contain only printable ASCII without whitespace")
		}
	}
	if strings.ContainsAny(origin, "?#@%\\") {
		return fmt.Errorf("origin must not contain query, fragment, userinfo, percent-encoding, or backslash")
	}
	separator := strings.Index(origin, "://")
	if separator <= 0 {
		return fmt.Errorf("origin must include a scheme")
	}
	scheme := origin[:separator]
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("origin scheme must be lowercase http or https")
	}
	rest := origin[separator+3:]
	if rest == "" {
		return fmt.Errorf("origin must include a host")
	}
	if strings.Contains(rest, "/") {
		return fmt.Errorf("origin must not include a path or trailing slash")
	}

	var host, port string
	if strings.HasPrefix(rest, "[") {
		end := strings.Index(rest, "]")
		if end < 0 {
			return fmt.Errorf("origin has an unterminated IPv6 literal")
		}
		literal := rest[1:end]
		address, err := netip.ParseAddr(literal)
		if err != nil || !address.Is6() || address.Zone() != "" || address.String() != literal {
			return fmt.Errorf("origin IPv6 literal must be lowercase canonical and bracketed")
		}
		after := rest[end+1:]
		if after != "" {
			if !strings.HasPrefix(after, ":") {
				return fmt.Errorf("origin has unexpected text after IPv6 literal")
			}
			port = after[1:]
			if port == "" {
				return fmt.Errorf("origin has an empty port")
			}
		}
		host = rest[:end+1]
	} else {
		if strings.Count(rest, ":") > 1 {
			return fmt.Errorf("origin IPv6 literals must be bracketed")
		}
		if index := strings.LastIndex(rest, ":"); index >= 0 {
			host = rest[:index]
			port = rest[index+1:]
			if port == "" {
				return fmt.Errorf("origin has an empty port")
			}
		} else {
			host = rest
		}
		if host == "" {
			return fmt.Errorf("origin must include a host")
		}
		if address, err := netip.ParseAddr(host); err == nil {
			if !address.Is4() || address.Zone() != "" || address.String() != host {
				return fmt.Errorf("origin IP literal must be canonical lowercase IPv4 or bracketed IPv6")
			}
		} else {
			lastLabel := host[strings.LastIndex(host, ".")+1:]
			if isWHATWGNumericHostLabel(lastLabel) {
				return fmt.Errorf("origin host ends in a number (WHATWG IPv4 numeric form) and is not a canonical dotted IPv4 or bracketed IPv6")
			}
			if len(host) > 253 || strings.HasSuffix(host, ".") || strings.HasPrefix(host, ".") {
				return fmt.Errorf("origin host must be lowercase without leading or trailing dot")
			}
			for _, label := range strings.Split(host, ".") {
				if label == "" || !releaseDNSLabelPattern.MatchString(label) {
					return fmt.Errorf("origin host is not a canonical lowercase DNS name or IP address")
				}
			}
		}
	}

	if port != "" {
		if len(port) > 5 {
			return fmt.Errorf("origin port is out of range")
		}
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return fmt.Errorf("origin port must contain only decimal digits")
			}
		}
		if len(port) > 1 && port[0] == '0' {
			return fmt.Errorf("origin port must not have leading zeros")
		}
		number, err := strconv.Atoi(port)
		if err != nil || number < 1 || number > 65535 {
			return fmt.Errorf("origin port must be between 1 and 65535")
		}
		if (scheme == "https" && number == 443) || (scheme == "http" && number == 80) {
			return fmt.Errorf("origin must omit the scheme default port")
		}
	}
	_ = host
	return nil
}

// isWHATWGNumericHostLabel reports whether the last host label matches
// WHATWG's "ends in a number" rule: all decimal digits, or 0x/0X followed by
// all hex digits. Browsers parse such hosts as IPv4, so canonical origins
// accept only canonical dotted IPv4 or bracketed canonical IPv6, never numeric
// DNS or shorthand forms.
func isWHATWGNumericHostLabel(label string) bool {
	if label == "" {
		return false
	}
	allDecimal := true
	for i := 0; i < len(label); i++ {
		if label[i] < '0' || label[i] > '9' {
			allDecimal = false
			break
		}
	}
	if allDecimal {
		return true
	}
	if len(label) > 2 && (strings.HasPrefix(label, "0x") || strings.HasPrefix(label, "0X")) {
		for i := 2; i < len(label); i++ {
			ch := label[i]
			if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')) {
				return false
			}
		}
		return true
	}
	return false
}

type releaseCertificate struct {
	Version          int    `json:"version"`
	Purpose          string `json:"purpose"`
	Service          string `json:"service"`
	Origin           string `json:"origin"`
	RootID           string `json:"root_id"`
	KeyID            string `json:"key_id"`
	ReleasePublicKey string `json:"release_public_key"`
	MinSequence      string `json:"min_sequence"`
	MaxSequence      string `json:"max_sequence"`
}

type releasePCRs struct {
	P0 string `json:"0"`
	P1 string `json:"1"`
	P2 string `json:"2"`
}

type releasePolicyEntry struct {
	ReleaseID   string      `json:"release_id"`
	ImageSHA256 string      `json:"image_sha256"`
	Measurement string      `json:"measurement"`
	PCRs        releasePCRs `json:"pcrs"`
}

type releasePolicy struct {
	Version  int                  `json:"version"`
	Purpose  string               `json:"purpose"`
	Origin   string               `json:"origin"`
	Sequence string               `json:"sequence"`
	Entries  []releasePolicyEntry `json:"entries"`
}

type certificateFile struct {
	RootID               string `json:"root_id"`
	Certificate          string `json:"certificate"`
	CertificateSignature string `json:"certificate_signature"`
}

type releaseBundle struct {
	Version              int    `json:"version"`
	RootID               string `json:"root_id"`
	Certificate          string `json:"certificate"`
	CertificateSignature string `json:"certificate_signature"`
	Policy               string `json:"policy"`
	PolicySignature      string `json:"policy_signature"`
}

type trustedReleaseRoot struct {
	ID        string `json:"id"`
	PublicKey string `json:"public_key"`
}

type trustedReleaseRoots struct {
	Version int                  `json:"version"`
	Roots   []trustedReleaseRoot `json:"roots"`
}

func parseReleaseCertificate(data []byte) (*releaseCertificate, error) {
	if !utf8Valid(data) {
		return nil, fmt.Errorf("certificate payload is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("certificate: %w", err)
	}
	allowed := map[string]bool{
		"version": true, "purpose": true, "service": true, "origin": true,
		"root_id": true, "key_id": true, "release_public_key": true,
		"min_sequence": true, "max_sequence": true,
	}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("certificate: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("certificate: missing required field %q", key)
		}
	}
	var parsed releaseCertificate
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return nil, fmt.Errorf("certificate.version: %w", err)
	}
	for key, target := range map[string]*string{
		"purpose": &parsed.Purpose, "service": &parsed.Service, "origin": &parsed.Origin,
		"root_id": &parsed.RootID, "key_id": &parsed.KeyID,
		"release_public_key": &parsed.ReleasePublicKey,
		"min_sequence":       &parsed.MinSequence, "max_sequence": &parsed.MaxSequence,
	} {
		if err := decodeString(raw[key], target); err != nil {
			return nil, fmt.Errorf("certificate.%s: %w", key, err)
		}
	}
	if parsed.Version != 1 {
		return nil, fmt.Errorf("certificate.version must be 1")
	}
	if parsed.Purpose != releaseCertificatePurpose {
		return nil, fmt.Errorf("certificate.purpose must be %s", releaseCertificatePurpose)
	}
	if parsed.Service != releaseService {
		return nil, fmt.Errorf("certificate.service must be %s", releaseService)
	}
	if err := validateCanonicalOrigin(parsed.Origin); err != nil {
		return nil, fmt.Errorf("certificate.origin: %w", err)
	}
	if err := validateReleaseIdentifier(parsed.RootID, "certificate.root_id"); err != nil {
		return nil, err
	}
	if err := validateReleaseIdentifier(parsed.KeyID, "certificate.key_id"); err != nil {
		return nil, err
	}
	if _, err := decodeCanonicalReleasePublicKey(parsed.ReleasePublicKey, "certificate.release_public_key"); err != nil {
		return nil, err
	}
	minSequence, err := parseCanonicalSequence(parsed.MinSequence)
	if err != nil {
		return nil, fmt.Errorf("certificate.min_sequence: %w", err)
	}
	maxSequence, err := parseCanonicalSequence(parsed.MaxSequence)
	if err != nil {
		return nil, fmt.Errorf("certificate.max_sequence: %w", err)
	}
	if minSequence > maxSequence {
		return nil, fmt.Errorf("certificate.min_sequence must not exceed max_sequence")
	}
	return &parsed, nil
}

func parseReleasePolicy(data []byte) (*releasePolicy, error) {
	if !utf8Valid(data) {
		return nil, fmt.Errorf("policy payload is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("policy: %w", err)
	}
	allowed := map[string]bool{"version": true, "purpose": true, "origin": true, "sequence": true, "entries": true}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("policy: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("policy: missing required field %q", key)
		}
	}
	var parsed releasePolicy
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return nil, fmt.Errorf("policy.version: %w", err)
	}
	for key, target := range map[string]*string{
		"purpose": &parsed.Purpose, "origin": &parsed.Origin, "sequence": &parsed.Sequence,
	} {
		if err := decodeString(raw[key], target); err != nil {
			return nil, fmt.Errorf("policy.%s: %w", key, err)
		}
	}
	if parsed.Version != 2 {
		return nil, fmt.Errorf("policy.version must be 2")
	}
	if parsed.Purpose != releasePolicyPurpose {
		return nil, fmt.Errorf("policy.purpose must be %s", releasePolicyPurpose)
	}
	if err := validateCanonicalOrigin(parsed.Origin); err != nil {
		return nil, fmt.Errorf("policy.origin: %w", err)
	}
	if _, err := parseCanonicalSequence(parsed.Sequence); err != nil {
		return nil, fmt.Errorf("policy.sequence: %w", err)
	}
	entriesRaw := bytes.TrimSpace(raw["entries"])
	if len(entriesRaw) == 0 || entriesRaw[0] != '[' {
		return nil, fmt.Errorf("policy.entries: must be an array")
	}
	var entryMessages []json.RawMessage
	if err := json.Unmarshal(entriesRaw, &entryMessages); err != nil {
		return nil, fmt.Errorf("policy.entries: invalid array")
	}
	if len(entryMessages) == 0 {
		return nil, fmt.Errorf("policy.entries must contain at least one entry")
	}
	parsed.Entries = make([]releasePolicyEntry, 0, len(entryMessages))
	seenReleaseIDs := make(map[string]bool)
	seenPCRTuples := make(map[string]bool)
	for index, entryRaw := range entryMessages {
		label := fmt.Sprintf("policy.entries[%d]", index)
		entryObject, err := decodeObject(entryRaw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", label, err)
		}
		entryAllowed := map[string]bool{"release_id": true, "image_sha256": true, "measurement": true, "pcrs": true}
		for key := range entryObject {
			if !entryAllowed[key] {
				return nil, fmt.Errorf("%s: unknown field %q", label, key)
			}
		}
		for key := range entryAllowed {
			if _, ok := entryObject[key]; !ok {
				return nil, fmt.Errorf("%s: missing required field %q", label, key)
			}
		}
		var entry releasePolicyEntry
		for key, target := range map[string]*string{
			"release_id": &entry.ReleaseID, "image_sha256": &entry.ImageSHA256,
			"measurement": &entry.Measurement,
		} {
			if err := decodeString(entryObject[key], target); err != nil {
				return nil, fmt.Errorf("%s.%s: %w", label, key, err)
			}
		}
		if err := validateReleaseIdentifier(entry.ReleaseID, label+".release_id"); err != nil {
			return nil, err
		}
		if !sha256HexPattern.MatchString(entry.ImageSHA256) {
			return nil, fmt.Errorf("%s.image_sha256 must be 64 lowercase hex characters", label)
		}
		runeCount := utf8.RuneCountInString(entry.Measurement)
		if runeCount < 1 || runeCount > 128 {
			return nil, fmt.Errorf("%s.measurement must be 1..128 characters", label)
		}
		for _, runeValue := range entry.Measurement {
			if unicode.IsControl(runeValue) {
				return nil, fmt.Errorf("%s.measurement must not contain control characters", label)
			}
		}
		pcrObject, err := decodeObject(entryObject["pcrs"])
		if err != nil {
			return nil, fmt.Errorf("%s.pcrs: %w", label, err)
		}
		pcrAllowed := map[string]bool{"0": true, "1": true, "2": true}
		for key := range pcrObject {
			if !pcrAllowed[key] {
				return nil, fmt.Errorf("%s.pcrs: unexpected PCR key %q", label, key)
			}
		}
		for key := range pcrAllowed {
			if _, ok := pcrObject[key]; !ok {
				return nil, fmt.Errorf("%s.pcrs: missing PCR key %q", label, key)
			}
		}
		for key, target := range map[string]*string{
			"0": &entry.PCRs.P0, "1": &entry.PCRs.P1, "2": &entry.PCRs.P2,
		} {
			if err := decodeString(pcrObject[key], target); err != nil {
				return nil, fmt.Errorf("%s.pcrs[%q]: %w", label, key, err)
			}
			if !releasePCRPattern.MatchString(*target) {
				return nil, fmt.Errorf("%s.pcrs[%q] must be 96 lowercase hex characters", label, key)
			}
		}
		if seenReleaseIDs[entry.ReleaseID] {
			return nil, fmt.Errorf("policy: duplicate release_id %q", entry.ReleaseID)
		}
		seenReleaseIDs[entry.ReleaseID] = true
		pcrTuple := entry.PCRs.P0 + ":" + entry.PCRs.P1 + ":" + entry.PCRs.P2
		if seenPCRTuples[pcrTuple] {
			return nil, fmt.Errorf("policy: duplicate complete PCR tuple")
		}
		seenPCRTuples[pcrTuple] = true
		parsed.Entries = append(parsed.Entries, entry)
	}
	return &parsed, nil
}

func parseTrustedReleaseRoots(data []byte) (*trustedReleaseRoots, error) {
	if !utf8Valid(data) {
		return nil, fmt.Errorf("trust roots is not valid UTF-8")
	}
	raw, err := decodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("trust roots: %w", err)
	}
	allowed := map[string]bool{"version": true, "roots": true}
	for key := range raw {
		if !allowed[key] {
			return nil, fmt.Errorf("trust roots: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, fmt.Errorf("trust roots: missing required field %q", key)
		}
	}
	var parsed trustedReleaseRoots
	if err := decodeStrict(raw["version"], &parsed.Version); err != nil {
		return nil, fmt.Errorf("trust roots.version: %w", err)
	}
	if parsed.Version != 1 {
		return nil, fmt.Errorf("trust roots.version must be 1")
	}
	rootsRaw := bytes.TrimSpace(raw["roots"])
	if len(rootsRaw) == 0 || rootsRaw[0] != '[' {
		return nil, fmt.Errorf("trust roots.roots must be an array")
	}
	var messages []json.RawMessage
	if err := json.Unmarshal(rootsRaw, &messages); err != nil {
		return nil, fmt.Errorf("trust roots.roots: invalid array")
	}
	if len(messages) == 0 {
		return nil, fmt.Errorf("trust roots.roots must contain at least one root")
	}
	seenIDs := make(map[string]bool)
	seenKeys := make(map[string]bool)
	for index, message := range messages {
		label := fmt.Sprintf("trust roots.roots[%d]", index)
		entryObject, err := decodeObject(message)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", label, err)
		}
		entryAllowed := map[string]bool{"id": true, "public_key": true}
		for key := range entryObject {
			if !entryAllowed[key] {
				return nil, fmt.Errorf("%s: unknown field %q", label, key)
			}
		}
		for key := range entryAllowed {
			if _, ok := entryObject[key]; !ok {
				return nil, fmt.Errorf("%s: missing required field %q", label, key)
			}
		}
		var root trustedReleaseRoot
		if err := decodeString(entryObject["id"], &root.ID); err != nil {
			return nil, fmt.Errorf("%s.id: %w", label, err)
		}
		if err := decodeString(entryObject["public_key"], &root.PublicKey); err != nil {
			return nil, fmt.Errorf("%s.public_key: %w", label, err)
		}
		if err := validateReleaseIdentifier(root.ID, label+".id"); err != nil {
			return nil, err
		}
		if seenIDs[root.ID] {
			return nil, fmt.Errorf("trust roots: duplicate root id %q", root.ID)
		}
		keyBytes, err := decodeCanonicalReleasePublicKey(root.PublicKey, label+".public_key")
		if err != nil {
			return nil, err
		}
		keyFingerprint := hex.EncodeToString(keyBytes)
		if seenKeys[keyFingerprint] {
			return nil, fmt.Errorf("trust roots: duplicate public key")
		}
		seenIDs[root.ID] = true
		seenKeys[keyFingerprint] = true
		parsed.Roots = append(parsed.Roots, root)
	}
	return &parsed, nil
}

func readCertificateFile(data []byte) (*certificateFile, []byte, []byte, error) {
	raw, err := decodeObject(data)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("certificate file: %w", err)
	}
	allowed := map[string]bool{"root_id": true, "certificate": true, "certificate_signature": true}
	for key := range raw {
		if !allowed[key] {
			return nil, nil, nil, fmt.Errorf("certificate file: unknown field %q", key)
		}
	}
	for key := range allowed {
		if _, ok := raw[key]; !ok {
			return nil, nil, nil, fmt.Errorf("certificate file: missing required field %q", key)
		}
	}
	var file certificateFile
	for key, target := range map[string]*string{
		"root_id": &file.RootID, "certificate": &file.Certificate,
		"certificate_signature": &file.CertificateSignature,
	} {
		if err := decodeString(raw[key], target); err != nil {
			return nil, nil, nil, fmt.Errorf("certificate file.%s: %w", key, err)
		}
	}
	if err := validateReleaseIdentifier(file.RootID, "certificate file.root_id"); err != nil {
		return nil, nil, nil, err
	}
	certBytes, err := decodeCanonicalBase64URL(file.Certificate, 0, "certificate file.certificate")
	if err != nil {
		return nil, nil, nil, err
	}
	signature, err := decodeCanonicalBase64URL(file.CertificateSignature, ed25519.SignatureSize, "certificate file.certificate_signature")
	if err != nil {
		return nil, nil, nil, err
	}
	parsedCert, err := parseReleaseCertificate(certBytes)
	if err != nil {
		return nil, nil, nil, err
	}
	if parsedCert.RootID != file.RootID {
		return nil, nil, nil, fmt.Errorf("certificate file.root_id does not match certificate payload root_id")
	}
	return &file, certBytes, signature, nil
}

func findTrustedRoot(roots *trustedReleaseRoots, rootID string) ([]byte, error) {
	for _, root := range roots.Roots {
		if root.ID == rootID {
			return decodeCanonicalReleasePublicKey(root.PublicKey, "trust root public_key")
		}
	}
	return nil, fmt.Errorf("untrusted root id %q", rootID)
}

type certifyOptions struct {
	RootKeyFile          string
	RootID               string
	ReleasePublicKeyFile string
	KeyID                string
	Origin               string
	MinSequence          string
	MaxSequence          string
	IssuanceLedgerDir    string
	Out                  string
}

func runCertify(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("certify", flag.ContinueOnError)
	flags.SetOutput(stderr)
	options := certifyOptions{}
	flags.StringVar(&options.RootKeyFile, "root-key-file", "", "path to the root Ed25519 private seed")
	flags.StringVar(&options.RootID, "root-id", "", "root id embedded in the certificate")
	flags.StringVar(&options.ReleasePublicKeyFile, "release-public-key", "", "path to the release Ed25519 public key")
	flags.StringVar(&options.KeyID, "key-id", "", "release key id")
	flags.StringVar(&options.Origin, "origin", "", "canonical origin")
	flags.StringVar(&options.MinSequence, "min-sequence", "", "inclusive minimum sequence")
	flags.StringVar(&options.MaxSequence, "max-sequence", "", "inclusive maximum sequence")
	flags.StringVar(&options.IssuanceLedgerDir, "issuance-ledger-dir", "", "per-origin root issuance ledger directory")
	flags.StringVar(&options.Out, "out", "", "path to write certificate.json")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("certify takes no positional arguments")
	}
	if options.RootKeyFile == "" || options.RootID == "" || options.ReleasePublicKeyFile == "" ||
		options.KeyID == "" || options.Origin == "" || options.MinSequence == "" ||
		options.MaxSequence == "" || options.IssuanceLedgerDir == "" || options.Out == "" {
		return fmt.Errorf("certify requires --root-key-file, --root-id, --release-public-key, --key-id, --origin, --min-sequence, --max-sequence, --issuance-ledger-dir, and --out")
	}
	if err := validateCanonicalOrigin(options.Origin); err != nil {
		return fmt.Errorf("origin: %w", err)
	}
	if err := validateReleaseIdentifier(options.RootID, "root-id"); err != nil {
		return err
	}
	if err := validateReleaseIdentifier(options.KeyID, "key-id"); err != nil {
		return err
	}
	minSequence, err := parseCanonicalSequence(options.MinSequence)
	if err != nil {
		return fmt.Errorf("min-sequence: %w", err)
	}
	maxSequence, err := parseCanonicalSequence(options.MaxSequence)
	if err != nil {
		return fmt.Errorf("max-sequence: %w", err)
	}
	if minSequence > maxSequence {
		return fmt.Errorf("min-sequence must not exceed max-sequence")
	}
	releasePublicKeyData, err := os.ReadFile(options.ReleasePublicKeyFile)
	if err != nil {
		return fmt.Errorf("read release public key: %w", err)
	}
	releasePublicKey, err := decodeKey32(releasePublicKeyData)
	if err != nil {
		return fmt.Errorf("release public key: %w", err)
	}
	rootKeyData, err := os.ReadFile(options.RootKeyFile)
	if err != nil {
		return fmt.Errorf("read root key file: %w", err)
	}
	rootSeed, err := decodeKey32(rootKeyData)
	if err != nil {
		return fmt.Errorf("root key: %w", err)
	}
	defer zeroBytes(rootSeed)
	rootPrivate := ed25519.NewKeyFromSeed(rootSeed)
	defer zeroBytes(rootPrivate)

	releasePublicKeyText := base64.RawURLEncoding.EncodeToString(releasePublicKey)
	ledgerPath, err := issuanceLedgerPath(options.IssuanceLedgerDir, options.Origin)
	if err != nil {
		return err
	}
	lockPath, err := issuanceLockPath(options.IssuanceLedgerDir, options.Origin)
	if err != nil {
		return err
	}
	indexPath := keyIDIndexPath(options.IssuanceLedgerDir)
	indexLockPath := keyIDIndexLockPath(options.IssuanceLedgerDir)
	// Lock order is global key_id index first, then the per-origin issuance
	// ledger. Both are non-blocking OS advisory locks released on process exit.
	indexLock, err := acquireFileLock(indexLockPath)
	if err != nil {
		return err
	}
	defer indexLock.release()
	lock, err := acquireFileLock(lockPath)
	if err != nil {
		return err
	}
	defer lock.release()

	highWater, exists, err := loadIssuanceLedger(ledgerPath, options.Origin)
	if err != nil {
		return err
	}
	if !exists {
		if minSequence != 1 {
			return fmt.Errorf("first issuance for %s must start at min-sequence 1", options.Origin)
		}
	} else if minSequence <= highWater {
		return fmt.Errorf("overlapping issuance: min-sequence %s must be above issuance high-water mark %d", options.MinSequence, highWater)
	}
	if _, err := reserveKeyIDBinding(indexPath, options.KeyID, options.Origin, releasePublicKeyText); err != nil {
		return err
	}
	if err := saveIssuanceLedger(ledgerPath, options.Origin, options.MaxSequence); err != nil {
		return fmt.Errorf("record issuance: %w", err)
	}

	certificate := releaseCertificate{
		Version:          1,
		Purpose:          releaseCertificatePurpose,
		Service:          releaseService,
		Origin:           options.Origin,
		RootID:           options.RootID,
		KeyID:            options.KeyID,
		ReleasePublicKey: releasePublicKeyText,
		MinSequence:      options.MinSequence,
		MaxSequence:      options.MaxSequence,
	}
	payload, err := json.Marshal(certificate)
	if err != nil {
		return err
	}
	message := append(append([]byte(nil), []byte(releaseCertificatePrefix)...), payload...)
	signature := ed25519.Sign(rootPrivate, message)
	output := certificateFile{
		RootID:               options.RootID,
		Certificate:          base64.RawURLEncoding.EncodeToString(payload),
		CertificateSignature: base64.RawURLEncoding.EncodeToString(signature),
	}
	encoded, err := json.MarshalIndent(output, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if err := writeFileDurable(options.Out, encoded, 0o644); err != nil {
		return fmt.Errorf("write certificate: %w", err)
	}
	fmt.Fprintf(stdout, "certified %s key %s for %s range [%s,%s]\n", options.RootID, options.KeyID, options.Origin, options.MinSequence, options.MaxSequence)
	return nil
}

type signReleaseOptions struct {
	PolicyPath      string
	CertificatePath string
	TrustRootsPath  string
	ReleaseKeyFile  string
	LedgerDir       string
	Out             string
}

type releaseHooks struct {
	beforeReserve func() error
	afterReserve  func() error
	afterSign     func() error
}

func runSignRelease(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("sign-release", flag.ContinueOnError)
	flags.SetOutput(stderr)
	options := signReleaseOptions{}
	flags.StringVar(&options.PolicyPath, "policy", "", "path to policy.json")
	flags.StringVar(&options.CertificatePath, "certificate", "", "path to certificate.json")
	flags.StringVar(&options.TrustRootsPath, "trust-roots", "", "path to trust-roots.json")
	flags.StringVar(&options.ReleaseKeyFile, "release-key-file", "", "path to the release Ed25519 private seed")
	flags.StringVar(&options.LedgerDir, "ledger-dir", "", "per-origin signer ledger directory")
	flags.StringVar(&options.Out, "out", "", "path to write bundle.json")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("sign-release takes no positional arguments")
	}
	if options.PolicyPath == "" || options.CertificatePath == "" || options.TrustRootsPath == "" ||
		options.ReleaseKeyFile == "" || options.LedgerDir == "" || options.Out == "" {
		return fmt.Errorf("sign-release requires --policy, --certificate, --trust-roots, --release-key-file, --ledger-dir, and --out")
	}
	if err := signRelease(options, releaseHooks{}); err != nil {
		return err
	}
	fmt.Fprintf(stdout, "signed release bundle to %s\n", options.Out)
	return nil
}

func signRelease(options signReleaseOptions, hooks releaseHooks) error {
	policyBytes, err := os.ReadFile(options.PolicyPath)
	if err != nil {
		return fmt.Errorf("read policy: %w", err)
	}
	policy, err := parseReleasePolicy(policyBytes)
	if err != nil {
		return err
	}
	certFileBytes, err := os.ReadFile(options.CertificatePath)
	if err != nil {
		return fmt.Errorf("read certificate: %w", err)
	}
	certificateFile, certBytes, certSignature, err := readCertificateFile(certFileBytes)
	if err != nil {
		return err
	}
	certificate, err := parseReleaseCertificate(certBytes)
	if err != nil {
		return err
	}
	rootsBytes, err := os.ReadFile(options.TrustRootsPath)
	if err != nil {
		return fmt.Errorf("read trust roots: %w", err)
	}
	roots, err := parseTrustedReleaseRoots(rootsBytes)
	if err != nil {
		return err
	}
	rootPublicKey, err := findTrustedRoot(roots, certificate.RootID)
	if err != nil {
		return err
	}
	certMessage := append(append([]byte(nil), []byte(releaseCertificatePrefix)...), certBytes...)
	if !ed25519.Verify(ed25519.PublicKey(rootPublicKey), certMessage, certSignature) {
		return fmt.Errorf("certificate signature verification failed under root %q", certificate.RootID)
	}
	if certificateFile.RootID != certificate.RootID {
		return fmt.Errorf("certificate root_id mismatch")
	}

	releaseKeyData, err := os.ReadFile(options.ReleaseKeyFile)
	if err != nil {
		return fmt.Errorf("read release key file: %w", err)
	}
	releaseSeed, err := decodeKey32(releaseKeyData)
	if err != nil {
		return fmt.Errorf("release key: %w", err)
	}
	defer zeroBytes(releaseSeed)
	releasePrivate := ed25519.NewKeyFromSeed(releaseSeed)
	defer zeroBytes(releasePrivate)
	derivedPublic := releasePrivate.Public().(ed25519.PublicKey)
	certificatePublic, err := decodeCanonicalReleasePublicKey(certificate.ReleasePublicKey, "certificate.release_public_key")
	if err != nil {
		return err
	}
	if !bytes.Equal(derivedPublic, certificatePublic) {
		return fmt.Errorf("release key file does not match certificate release_public_key")
	}

	if policy.Origin != certificate.Origin {
		return fmt.Errorf("policy origin %q does not match certificate origin %q", policy.Origin, certificate.Origin)
	}
	policySequence, err := parseCanonicalSequence(policy.Sequence)
	if err != nil {
		return fmt.Errorf("policy.sequence: %w", err)
	}
	minSequence, _ := parseCanonicalSequence(certificate.MinSequence)
	maxSequence, _ := parseCanonicalSequence(certificate.MaxSequence)
	if policySequence < minSequence || policySequence > maxSequence {
		return fmt.Errorf("policy sequence %s is outside certificate range [%s,%s]", policy.Sequence, certificate.MinSequence, certificate.MaxSequence)
	}

	policyDigest := sha256.Sum256(policyBytes)
	policyHash := hex.EncodeToString(policyDigest[:])
	// Check the served size before burning a durable reservation.
	draft := releaseBundle{
		Version:              1,
		RootID:               certificate.RootID,
		Certificate:          certificateFile.Certificate,
		CertificateSignature: certificateFile.CertificateSignature,
		Policy:               base64.RawURLEncoding.EncodeToString(policyBytes),
		PolicySignature:      base64.RawURLEncoding.EncodeToString(make([]byte, ed25519.SignatureSize)),
	}
	draftBytes, err := json.Marshal(draft)
	if err != nil {
		return err
	}
	if len(draftBytes)+1 > maxReleaseBundleBytes {
		return fmt.Errorf("release bundle would exceed %d bytes", maxReleaseBundleBytes)
	}

	ledgerPath, err := signerLedgerPath(options.LedgerDir, certificate.Origin)
	if err != nil {
		return err
	}
	lockPath, err := signerLockPath(options.LedgerDir, certificate.Origin)
	if err != nil {
		return err
	}
	lock, err := acquireFileLock(lockPath)
	if err != nil {
		return err
	}
	defer lock.release()

	if hooks.beforeReserve != nil {
		if err := hooks.beforeReserve(); err != nil {
			return err
		}
	}
	if _, _, err := reservePolicySequence(ledgerPath, certificate.Origin, policy.Sequence, policyHash); err != nil {
		return err
	}
	if hooks.afterReserve != nil {
		if err := hooks.afterReserve(); err != nil {
			return err
		}
	}

	policySignature := ed25519.Sign(releasePrivate, append(append([]byte(nil), []byte(releasePolicyPrefix)...), policyBytes...))
	if hooks.afterSign != nil {
		if err := hooks.afterSign(); err != nil {
			return err
		}
	}
	bundle := releaseBundle{
		Version:              1,
		RootID:               certificate.RootID,
		Certificate:          certificateFile.Certificate,
		CertificateSignature: certificateFile.CertificateSignature,
		Policy:               base64.RawURLEncoding.EncodeToString(policyBytes),
		PolicySignature:      base64.RawURLEncoding.EncodeToString(policySignature),
	}
	encoded, err := json.Marshal(bundle)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxReleaseBundleBytes {
		return fmt.Errorf("release bundle exceeds %d bytes", maxReleaseBundleBytes)
	}
	if err := writeFileDurable(options.Out, encoded, 0o644); err != nil {
		return fmt.Errorf("write bundle: %w", err)
	}
	return nil
}
