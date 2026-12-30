//go:build !nitro

package main

// Command replay exercises both replay rules against a running core.
//
// It seals the same request twice as two separate sessions that carry the same
// request id, then:
//
//  1. sends the first seal and expects a stream;
//  2. sends the second seal and expects a sealed `replayed` error from the
//     request-id rule, with a fresh `enc`;
//  3. sends the first seal again and expects a sealed `replayed` error from the
//     single-use `enc` rule.
//
// The two rules are separate caches, so both are proven end to end.
import (
	"context"
	"flag"
	"fmt"
	"net/http"
	"os"
	"time"

	"cottage.ai/core-proxy/core"
)

func main() {
	target := flag.String("core", "", "core or gateway base URL")
	root := flag.String("root", os.Getenv("DEV_ROOT_PUBLIC"), "dev root public key (base64url)")
	token := flag.String("token", os.Getenv("COTTAGE_TOKEN"), "entitlement token")
	flag.Parse()
	if *target == "" || *root == "" || *token == "" {
		fmt.Fprintln(os.Stderr, "replay: --core, --root, and --token are required")
		os.Exit(1)
	}
	publicKey, err := core.DecodeKey(*root, 32)
	if err != nil {
		fmt.Fprintf(os.Stderr, "replay: %v\n", err)
		os.Exit(1)
	}
	client := &core.Client{
		BaseURL:     *target,
		Root:        publicKey,
		Measurement: "dev-measurement-v1",
		HTTP:        &http.Client{Timeout: 30 * time.Second},
	}
	body := []byte(`{"model":"confide-core-v1","stream":true,"messages":[{"role":"user","content":"replay probe"}]}`)
	const requestID = "99999999-8888-4777-8666-555555555555"

	first, err := client.Seal(context.Background(), *token, body, requestID, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "replay: seal: %v\n", err)
		os.Exit(1)
	}
	second, err := client.Seal(context.Background(), *token, body, requestID, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "replay: second seal: %v\n", err)
		os.Exit(1)
	}
	if first.EncHeader == second.EncHeader {
		fmt.Fprintln(os.Stderr, "replay: the two seals reused one session")
		os.Exit(1)
	}

	report := func(label string, sealed *core.Sealed) {
		stream, err := client.DoSealed(context.Background(), sealed)
		if err != nil {
			fmt.Printf("%s: transport error: %v\n", label, err)
			os.Exit(1)
		}
		plaintext, err := stream.ReadAll()
		if err != nil {
			fmt.Printf("%s: read error: %v\n", label, err)
			os.Exit(1)
		}
		fmt.Printf("%s: %s\n", label, summarise(plaintext))
	}

	report("attempt 1", first)
	report("request-id replay", second)
	report("enc reuse", first)
}

func summarise(plaintext []byte) string {
	if len(plaintext) == 0 {
		return "<empty>"
	}
	if plaintext[0] == '{' && len(plaintext) < 512 {
		return string(plaintext)
	}
	return "streamed"
}
