// Command tool validates, signs, and verifies the Nitro measurement manifest
// and certifies release keys and signs release-trust bundles.
//
// It uses the Go standard library and the repository's pinned x/sys dependency
// for advisory ledger locks. Private keys are read only from the named files
// and are never printed.
package main

import (
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}
	var err error
	switch args[0] {
	case "validate":
		err = runValidate(args[1:], stdout, stderr)
	case "sign":
		err = runSign(args[1:], stdout, stderr)
	case "verify":
		err = runVerify(args[1:], stdout, stderr)
	case "inspect":
		err = runInspect(args[1:], stdout, stderr)
	case "key-to-hex":
		err = runKeyToHex(args[1:], stdout, stderr)
	case "certify":
		err = runCertify(args[1:], stdout, stderr)
	case "sign-release":
		err = runSignRelease(args[1:], stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "error: unknown subcommand %q\n", args[0])
		printUsage(stderr)
		return 2
	}
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	return 0
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `usage:
  tool validate --manifest <path>
  tool sign --manifest <path> --out <path> --key-id <id>
  tool verify --manifest <path> --signature <path> --public-key-file <path>
  tool inspect --manifest <path>
  tool key-to-hex --public-key-file <path>
  tool certify --root-key-file <path> --root-id <id> --release-public-key <path> --key-id <id> --origin <origin> --min-sequence <n> --max-sequence <n> --issuance-ledger-dir <dir> --out <path>
  tool sign-release --policy <path> --certificate <path> --trust-roots <path> --release-key-file <path> --ledger-dir <dir> --out <path>

The manifest signing key is read only from the file named by
COTTAGE_RELEASE_SIGNING_KEY_FILE (raw 32-byte Ed25519 seed, or standard/base64url
base64 of the 32-byte seed). certify and sign-release key path flags accept raw
32-byte keys or standard/base64url base64 (padded or unpadded) of 32 bytes; hex
is rejected.`)
}

func runValidate(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("validate", flag.ContinueOnError)
	flags.SetOutput(stderr)
	manifestPath := flags.String("manifest", "", "path to nitro-manifest.json")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("validate takes no positional arguments")
	}
	if *manifestPath == "" {
		return fmt.Errorf("--manifest is required")
	}
	data, err := os.ReadFile(*manifestPath)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	parsed, err := parseManifest(data)
	if err != nil {
		return err
	}
	if err := validateManifest(parsed); err != nil {
		return err
	}
	kind := "release"
	if parsed.Placeholder {
		kind = "placeholder"
	}
	fmt.Fprintf(stdout, "valid %s manifest: %s\n", kind, parsed.Measurement)
	return nil
}

func runSign(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("sign", flag.ContinueOnError)
	flags.SetOutput(stderr)
	manifestPath := flags.String("manifest", "", "path to nitro-manifest.json")
	outPath := flags.String("out", "", "path to write the detached signature JSON")
	keyID := flags.String("key-id", "", "release signing key id")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("sign takes no positional arguments")
	}
	if *manifestPath == "" || *outPath == "" || *keyID == "" {
		return fmt.Errorf("--manifest, --out, and --key-id are required")
	}
	if err := validateKeyID(*keyID); err != nil {
		return err
	}
	keyFile := os.Getenv("COTTAGE_RELEASE_SIGNING_KEY_FILE")
	if keyFile == "" {
		return fmt.Errorf("COTTAGE_RELEASE_SIGNING_KEY_FILE is required")
	}
	keyData, err := os.ReadFile(keyFile)
	if err != nil {
		return fmt.Errorf("read signing key file: %w", err)
	}
	seed, err := decodeKey32(keyData)
	if err != nil {
		return fmt.Errorf("signing key: %w", err)
	}
	defer zeroBytes(seed)

	manifestBytes, err := os.ReadFile(*manifestPath)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	parsed, err := parseManifest(manifestBytes)
	if err != nil {
		return err
	}
	if err := validateManifest(parsed); err != nil {
		return err
	}
	if parsed.Placeholder {
		return fmt.Errorf("refusing to sign a placeholder manifest")
	}
	signature, err := signManifest(manifestBytes, seed, *keyID)
	if err != nil {
		return err
	}
	if err := writeSignatureFile(*outPath, signature); err != nil {
		return fmt.Errorf("write signature: %w", err)
	}
	fmt.Fprintf(stdout, "signed %s with key %s\n", *manifestPath, *keyID)
	return nil
}

func runVerify(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	flags.SetOutput(stderr)
	manifestPath := flags.String("manifest", "", "path to nitro-manifest.json")
	signaturePath := flags.String("signature", "", "path to the detached signature JSON")
	publicKeyPath := flags.String("public-key-file", "", "path to the 32-byte Ed25519 public key")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("verify takes no positional arguments")
	}
	if *manifestPath == "" || *signaturePath == "" || *publicKeyPath == "" {
		return fmt.Errorf("--manifest, --signature, and --public-key-file are required")
	}
	manifestBytes, err := os.ReadFile(*manifestPath)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	signatureBytes, err := os.ReadFile(*signaturePath)
	if err != nil {
		return fmt.Errorf("read signature: %w", err)
	}
	publicKeyData, err := os.ReadFile(*publicKeyPath)
	if err != nil {
		return fmt.Errorf("read public key: %w", err)
	}
	publicKey, err := decodeKey32(publicKeyData)
	if err != nil {
		return fmt.Errorf("public key: %w", err)
	}
	if err := verifySignedManifest(manifestBytes, signatureBytes, publicKey); err != nil {
		return err
	}
	parsed, err := parseManifest(manifestBytes)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "verified %s: %s\n", *manifestPath, parsed.Measurement)
	return nil
}

func runInspect(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("inspect", flag.ContinueOnError)
	flags.SetOutput(stderr)
	manifestPath := flags.String("manifest", "", "path to nitro-manifest.json")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("inspect takes no positional arguments")
	}
	if *manifestPath == "" {
		return fmt.Errorf("--manifest is required")
	}
	data, err := os.ReadFile(*manifestPath)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	parsed, err := parseManifest(data)
	if err != nil {
		return err
	}
	if err := validateManifest(parsed); err != nil {
		return err
	}
	fmt.Fprintf(stdout, "placeholder=%t\n", parsed.Placeholder)
	fmt.Fprintf(stdout, "measurement=%s\n", parsed.Measurement)
	for _, entry := range []struct {
		key   string
		value *string
	}{
		{"source_revision", parsed.SourceRevision},
		{"image_sha256", parsed.ImageSHA256},
		{"oci_image_digest", parsed.OCIImageDigest},
		{"source_tag", parsed.SourceTag},
		{"build_recipe_sha256", parsed.BuildRecipeSHA},
	} {
		if entry.value != nil {
			fmt.Fprintf(stdout, "%s=%s\n", entry.key, *entry.value)
		}
	}
	fmt.Fprintf(stdout, "lockfile_count=%d\n", len(parsed.LockfileHashes))
	return nil
}

func runKeyToHex(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("key-to-hex", flag.ContinueOnError)
	flags.SetOutput(stderr)
	publicKeyPath := flags.String("public-key-file", "", "path to the 32-byte Ed25519 public key")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("key-to-hex takes no positional arguments")
	}
	if *publicKeyPath == "" {
		return fmt.Errorf("--public-key-file is required")
	}
	data, err := os.ReadFile(*publicKeyPath)
	if err != nil {
		return fmt.Errorf("read public key: %w", err)
	}
	trimmed := strings.TrimSpace(string(data))
	if sha256HexPattern.MatchString(trimmed) {
		key, decodeErr := hex.DecodeString(trimmed)
		if decodeErr != nil || len(key) != 32 {
			return fmt.Errorf("public key: invalid hex encoding")
		}
		if allZero(key) {
			return fmt.Errorf("public key: key must not be all zero")
		}
		fmt.Fprintf(stdout, "%s\n", trimmed)
		return nil
	}
	key, err := decodeKey32(data)
	if err != nil {
		return fmt.Errorf("public key: %w", err)
	}
	fmt.Fprintf(stdout, "%s\n", hex.EncodeToString(key))
	return nil
}
