//go:build !nitro && !off

package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"os"

	"cottage.ai/core-proxy/core"
)

// DefaultDevMeasurement is the measurement the reference dev harness reports.
// A dev build is a test harness, not a trust claim; the local proxy pins this
// value at build time, and a release build must not contain it.
const DefaultDevMeasurement = "dev-measurement-v1"

func bootSessionKey() ([]byte, error) {
	value, err := secretValue("COTTAGE_SESSION_PRIVATE_KEY")
	if err != nil {
		return nil, err
	}
	if value != "" {
		return core.DecodeKey(value, core.KeyLen)
	}
	key := make([]byte, core.KeyLen)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	return key, nil
}

func bootAttestor() (core.Attestor, error) {
	seedValue, err := secretValue("COTTAGE_DEV_ROOT_PRIVATE_KEY")
	if err != nil {
		return nil, err
	}
	if seedValue == "" {
		return nil, errors.New("COTTAGE_DEV_ROOT_PRIVATE_KEY is required in dev mode")
	}
	seed, err := core.DecodeKey(seedValue, ed25519.SeedSize)
	if err != nil {
		return nil, err
	}
	root := ed25519.NewKeyFromSeed(seed)
	return core.NewDevAttestor(root, envOr("COTTAGE_DEV_MEASUREMENT", DefaultDevMeasurement), 0)
}

func bootUpstream() (core.Upstream, error) {
	endpoint := envOr("COTTAGE_UPSTREAM_URL", "http://127.0.0.1:8081/v1/chat/completions")
	apiKey, err := secretValue("TINFOIL_API_KEY")
	if err != nil {
		return nil, err
	}
	return core.NewHTTPUpstream(endpoint, apiKey)
}

// kagiBaseURL returns the dev Kagi API base URL. Dev and off builds may point
// it at a loopback mock; nitro builds ignore the override.
func kagiBaseURL() string {
	if value := os.Getenv("COTTAGE_KAGI_BASE_URL"); value != "" {
		return value
	}
	return core.DefaultKagiBaseURL
}

// bootWeb builds the optional web search provider. A missing KAGI_API_KEY
// leaves chat working and makes the web routes answer sealed web_unavailable.
func bootWeb() (core.Web, error) {
	apiKey, err := secretValue("KAGI_API_KEY")
	if err != nil {
		return nil, err
	}
	if apiKey == "" {
		return nil, nil
	}
	client, err := core.NewKagiClient(apiKey, kagiBaseURL(), nil)
	if err != nil {
		return nil, err
	}
	return client, nil
}
