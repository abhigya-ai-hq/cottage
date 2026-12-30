package core

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestResponseHeadRoundTripAndAllowlist(t *testing.T) {
	head := newResponseHead(http.StatusTooManyRequests, http.Header{
		"Content-Type":            []string{" application/json "},
		"Retry-After":             []string{"7"},
		"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=2"},
		"X-Secret":                []string{"nope"},
		"Set-Cookie":              []string{"nope"},
	})
	if head.Version != Version || head.Status != 429 {
		t.Fatalf("head = %+v", head)
	}
	if len(head.Headers) != 3 ||
		head.Headers["content-type"] != "application/json" ||
		head.Headers["retry-after"] != "7" ||
		head.Headers["x-tinfoil-usage-metrics"] != "prompt_tokens=2" {
		t.Fatalf("headers = %v", head.Headers)
	}
	encoded, err := head.encode()
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	parsed, err := parseResponseHead(encoded)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if parsed.Status != 429 || parsed.Headers["retry-after"] != "7" {
		t.Fatalf("parsed = %+v", parsed)
	}
}

func TestResponseHeadAcceptsLowercaseHeaderMap(t *testing.T) {
	head := newResponseHead(http.StatusOK, http.Header{
		"content-type": []string{"audio/wav"},
	})
	if head.Headers["content-type"] != "audio/wav" {
		t.Fatalf("headers = %v", head.Headers)
	}
}

func TestResponseHeadEncodingUsesEmptyHeadersObject(t *testing.T) {
	encoded, err := ResponseHead{Version: Version, Status: http.StatusNoContent}.encode()
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if string(encoded) != `{"version":1,"status":204,"headers":{}}` {
		t.Fatalf("encoded = %s", encoded)
	}
}

func TestParseResponseHeadRejectsInvalidShapes(t *testing.T) {
	cases := map[string]string{
		"not json":           `not json`,
		"array":              `[]`,
		"wrong version":      `{"version":2,"status":200,"headers":{}}`,
		"status low":         `{"version":1,"status":99,"headers":{}}`,
		"status high":        `{"version":1,"status":600,"headers":{}}`,
		"unknown field":      `{"version":1,"status":200,"headers":{},"extra":true}`,
		"duplicate field":    `{"version":1,"version":1,"status":200,"headers":{}}`,
		"trailing":           `{"version":1,"status":200,"headers":{}} {}`,
		"non-allowlisted":    `{"version":1,"status":200,"headers":{"set-cookie":"a=b"}}`,
		"uppercase key":      `{"version":1,"status":200,"headers":{"Content-Type":"text/plain"}}`,
		"newline value":      `{"version":1,"status":200,"headers":{"content-type":"text/plain\r\nx: y"}}`,
		"non-object headers": `{"version":1,"status":200,"headers":[]}`,
	}
	for name, input := range cases {
		if _, err := parseResponseHead([]byte(input)); err == nil {
			t.Fatalf("%s must be rejected", name)
		}
	}
}

func TestResponseHeadRejectsNonStringHeaders(t *testing.T) {
	var decoded ResponseHead
	if err := json.Unmarshal([]byte(`{"version":1,"status":200,"headers":{"content-type":1}}`), &decoded); err == nil {
		t.Fatal("a numeric header value must be rejected by the decoder")
	}
	if _, err := parseResponseHead([]byte(`{"version":1,"status":200,"headers":{"content-type":null}}`)); err == nil {
		t.Fatal("a null header value must be rejected")
	}
}
