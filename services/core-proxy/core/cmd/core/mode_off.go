//go:build off

package main

import (
	"errors"
	"os"

	"cottage.ai/core-proxy/core"
)

func bootSessionKey() ([]byte, error) {
	value := os.Getenv("COTTAGE_OFF_PRIVATE_KEY")
	if value == "" {
		return nil, errors.New("COTTAGE_OFF_PRIVATE_KEY is required in off mode")
	}
	return core.DecodeKey(value, core.KeyLen)
}

func bootAttestor() (core.Attestor, error) {
	return core.NewOffAttestor()
}

func bootUpstream() (core.Upstream, error) {
	endpoint := envOr("COTTAGE_UPSTREAM_URL", "http://127.0.0.1:8081/v1/chat/completions")
	return core.NewHTTPUpstream(endpoint, "")
}

func kagiBaseURL() string {
	if value := os.Getenv("COTTAGE_KAGI_BASE_URL"); value != "" {
		return value
	}
	return core.DefaultKagiBaseURL
}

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
