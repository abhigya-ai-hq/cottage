//go:build !nitro

// Command probe is a test client for the sealed protocol. It attests and
// verifies the core through the Go reference client, seals one request, writes
// the response head and body to files, and exits nonzero on any attestation,
// transport, or sealed-protocol error.
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"cottage.ai/core-proxy/core"
)

func main() {
	coreURL := flag.String("core", "", "gateway or core origin")
	rootText := flag.String("root", "", "dev root public key (base64 or base64url)")
	token := flag.String("token", os.Getenv("COTTAGE_TOKEN"), "entitlement token")
	measurement := flag.String("measurement", "dev-measurement-v1", "expected dev measurement")
	routeName := flag.String("route", "chat", "sealed route")
	bodyFile := flag.String("body-file", "", "request body file")
	headFile := flag.String("head", "", "response head output file")
	outFile := flag.String("out", "", "response body output file")
	flag.Parse()

	headPath := ""
	if *headFile != "" {
		headPath = *headFile
		if err := os.Remove(headPath); err != nil && !os.IsNotExist(err) {
			fail("clear head: %v", err)
		}
	}
	if *coreURL == "" || *rootText == "" || *token == "" || *bodyFile == "" || *outFile == "" {
		fmt.Fprintln(os.Stderr, "probe: --core, --root, --token, --body-file, and --out are required")
		os.Exit(2)
	}
	root, err := core.DecodeKey(*rootText, core.KeyLen)
	if err != nil {
		fail("decode root: %v", err)
	}
	body, err := os.ReadFile(*bodyFile)
	if err != nil {
		fail("read body: %v", err)
	}
	client := &core.Client{
		BaseURL:     *coreURL,
		Root:        ed25519.PublicKey(root),
		Measurement: *measurement,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	stream, err := client.DoRoute(ctx, core.Route(*routeName), *token, body)
	if err != nil {
		fail("request: %v", err)
	}
	if head, ok := stream.Head(); ok && headPath != "" {
		encoded, err := json.Marshal(head)
		if err != nil {
			fail("encode head: %v", err)
		}
		if err := os.WriteFile(headPath, encoded, 0o600); err != nil {
			fail("write head: %v", err)
		}
	}
	payload, err := stream.ReadAll()
	if err != nil {
		fail("read body: %v", err)
	}
	if err := os.WriteFile(*outFile, payload, 0o600); err != nil {
		fail("write body: %v", err)
	}
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "probe: "+format+"\n", args...)
	os.Exit(1)
}
