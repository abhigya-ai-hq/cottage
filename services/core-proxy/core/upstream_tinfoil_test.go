//go:build nitro

package core

import (
	"testing"
)

func TestChatEndpoint(t *testing.T) {
	cases := map[string]string{
		// A RouterHTTPClient reports its origin plus a slash.
		"https://router.example/":       "https://router.example/v1/chat/completions",
		"https://router.example":        "https://router.example/v1/chat/completions",
		"https://router.example/mount/": "https://router.example/mount/v1/chat/completions",
		// A base that already carries the API prefix, as the Tinfoil OpenAI
		// client's `defaultAPIPath = "/v1/"` convention allows, is not given a
		// second prefix.
		"https://router.example/v1":  "https://router.example/v1/chat/completions",
		"https://router.example/v1/": "https://router.example/v1/chat/completions",
		// A base URL that already names the endpoint is kept as it is.
		"https://router.example/v1/chat/completions": "https://router.example/v1/chat/completions",
	}
	for base, want := range cases {
		got, err := chatEndpoint(base)
		if err != nil {
			t.Fatalf("chatEndpoint(%q): %v", base, err)
		}
		if got != want {
			t.Fatalf("chatEndpoint(%q) = %q, want %q", base, got, want)
		}
	}
	if _, err := chatEndpoint(""); err == nil {
		t.Fatal("an empty base url must be rejected")
	}
	if _, err := chatEndpoint("/"); err == nil {
		t.Fatal("a slash-only base url must be rejected")
	}
}

func TestRouteEndpointCoversActiveRoutes(t *testing.T) {
	base := "https://router.example/"
	cases := []struct {
		route Route
		want  string
	}{
		{RouteChat, "https://router.example/v1/chat/completions"},
		{RouteModels, "https://router.example/v1/models"},
		{RouteSpeech, "https://router.example/v1/audio/speech"},
	}
	for _, testCase := range cases {
		got, err := routeEndpoint(base, testCase.route)
		if err != nil {
			t.Fatalf("routeEndpoint(%q): %v", testCase.route, err)
		}
		if got != testCase.want {
			t.Fatalf("routeEndpoint(%q) = %q, want %q", testCase.route, got, testCase.want)
		}
	}
	// A full route URL is normalised to the selected route.
	got, err := routeEndpoint("https://router.example/v1/audio/speech", RouteModels)
	if err != nil || got != "https://router.example/v1/models" {
		t.Fatalf("routeEndpoint full url = %q, %v", got, err)
	}
	if _, err := routeEndpoint("https://router.example/", Route("unknown")); err == nil {
		t.Fatal("an unknown route must be rejected")
	}
}
