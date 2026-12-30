package main

// Command mint-token prints an entitlement token for the dev harness.
//
// The seed comes from COTTAGE_ENTITLEMENT_SEED. Tokens are test material: the
// core verifies them, and nothing in a release build can mint one.
import (
	"flag"
	"fmt"
	"os"
	"time"

	"cottage.ai/core-proxy/mocks"
)

func main() {
	subject := flag.String("subject", "user-test-1", "token subject")
	scope := flag.String("scope", "chat", "token scope")
	expiry := flag.Int64("exp", 0, "expiry in Unix seconds (0 means one hour from now)")
	seed := flag.String("seed", os.Getenv("COTTAGE_ENTITLEMENT_SEED"), "base64url 32-byte Ed25519 seed")
	flag.Parse()

	if *seed == "" {
		fmt.Fprintln(os.Stderr, "mint-token: a seed is required (--seed or COTTAGE_ENTITLEMENT_SEED)")
		os.Exit(1)
	}
	keys, err := mocks.KeyPairFromBase64(*seed)
	if err != nil {
		fmt.Fprintf(os.Stderr, "mint-token: %v\n", err)
		os.Exit(1)
	}
	expires := *expiry
	if expires == 0 {
		expires = time.Now().Add(time.Hour).Unix()
	}
	issuer, err := mocks.NewIssuerFor(keys)
	if err != nil {
		fmt.Fprintf(os.Stderr, "mint-token: %v\n", err)
		os.Exit(1)
	}
	issued, err := issuer.Issue(*subject, expires, *scope)
	if err != nil {
		fmt.Fprintf(os.Stderr, "mint-token: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(issued)
}
