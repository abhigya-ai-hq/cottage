package main

// Command gen-keys prints a fresh test key set.
//
// It is the dev harness's key source: an Ed25519 root for dev attestation and
// an Ed25519 key for entitlements. Neither is ever a production key.
import (
	"encoding/json"
	"flag"
	"fmt"
	"os"

	"cottage.ai/core-proxy/mocks"
)

func main() {
	format := flag.String("format", "shell", "output format: shell or json")
	flag.Parse()

	root, err := mocks.NewKeyPair()
	if err != nil {
		fmt.Fprintf(os.Stderr, "gen-keys: %v\n", err)
		os.Exit(1)
	}
	entitlement, err := mocks.NewKeyPair()
	if err != nil {
		fmt.Fprintf(os.Stderr, "gen-keys: %v\n", err)
		os.Exit(1)
	}

	if *format == "json" {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]string{
			"dev_root_seed":      root.SeedBase64URL(),
			"dev_root_public":    root.PublicBase64URL(),
			"entitlement_seed":   entitlement.SeedBase64URL(),
			"entitlement_public": entitlement.PublicBase64URL(),
		})
		return
	}
	fmt.Printf("DEV_ROOT_SEED=%s\n", root.SeedBase64URL())
	fmt.Printf("DEV_ROOT_PUBLIC=%s\n", root.PublicBase64URL())
	fmt.Printf("ENTITLEMENT_SEED=%s\n", entitlement.SeedBase64URL())
	fmt.Printf("ENTITLEMENT_PUBLIC=%s\n", entitlement.PublicBase64URL())
}
