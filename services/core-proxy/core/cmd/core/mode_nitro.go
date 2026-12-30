//go:build nitro

package main

import (
	"crypto/rand"
	"errors"
	"os"

	"cottage.ai/core-proxy/core"
)

// bootSessionKey returns the X25519 key whose public half goes into the Nitro
// document.
//
// It is generated per boot and never read from the environment: an operator who
// sets the process environment must not be able to learn the key that the
// enclave advertises, because that would hand the host the plaintext the
// enclave exists to hide. There is no override in a release build.
func bootSessionKey() ([]byte, error) {
	key := make([]byte, core.KeyLen)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	return key, nil
}

func bootAttestor() (core.Attestor, error) {
	return core.NewNitroAttestor(os.Getenv("COTTAGE_NSM_DEVICE"))
}

func bootUpstream() (core.Upstream, error) {
	apiKey, err := secretValue("TINFOIL_API_KEY")
	if err != nil {
		return nil, err
	}
	if apiKey == "" {
		return nil, errors.New("TINFOIL_API_KEY is required in nitro mode")
	}
	return core.NewTinfoilUpstream(apiKey)
}

// kagiBaseURL is fixed for release builds. COTTAGE_KAGI_BASE_URL is not read.
func kagiBaseURL() string {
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
