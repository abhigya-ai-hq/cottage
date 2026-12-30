package core

import (
	"encoding/json"
	"strings"
	"testing"
)

func validEnvelope(body []byte) []byte {
	envelope, err := buildEnvelope(RouteChat, "00000000-0000-4000-8000-000000000000", 1700000000, "abc.def", body)
	if err != nil {
		panic(err)
	}
	return envelope
}

func TestParseEnvelopeRejectsUnknownFields(t *testing.T) {
	envelope := validEnvelope([]byte(`{"model":"m"}`))
	withExtra := strings.Replace(
		string(envelope),
		`"token":"abc.def",`,
		`"token":"abc.def","model_of_the_world":"x",`,
		1,
	)
	if _, err := parseEnvelope([]byte(withExtra)); err == nil {
		t.Fatal("an unknown envelope field must be rejected")
	}
}

func TestParseEnvelopeRejectsDuplicateKeys(t *testing.T) {
	envelope := validEnvelope([]byte(`{"model":"m"}`))
	duplicated := strings.Replace(
		string(envelope),
		`"token":"abc.def",`,
		`"token":"abc.def","token":"abc.def",`,
		1,
	)
	if _, err := parseEnvelope([]byte(duplicated)); err == nil {
		t.Fatal("a duplicate top-level key must be rejected")
	}
}

func TestParseEnvelopeRejectsTrailingData(t *testing.T) {
	envelope := validEnvelope([]byte(`{"model":"m"}`))
	for name, suffix := range map[string]string{
		"second object":  `{"second":true}`,
		"stray brace":    `}`,
		"stray bracket":  `]`,
		"bare value":     `1`,
		"second array":   `[]`,
		"junk after gap": ` }`,
	} {
		withTrailing := append(append([]byte{}, envelope...), []byte(suffix)...)
		if _, err := parseEnvelope(withTrailing); err == nil {
			t.Fatalf("trailing data (%s) must be rejected", name)
		}
	}
	// Whitespace after the object is not trailing data.
	withSpace := append(append([]byte{}, envelope...), ' ', '\n', '\t')
	if _, err := parseEnvelope(withSpace); err != nil {
		t.Fatalf("trailing whitespace: %v", err)
	}
}

func TestParseEnvelopeAcceptsDuplicateKeysInsideTheBody(t *testing.T) {
	// The body is the client's JSON and is forwarded as is; a duplicate key
	// inside it belongs to the caller, not to the envelope.
	body := []byte(`{"model":"m","model":"n"}`)
	if _, err := parseEnvelope(validEnvelope(body)); err != nil {
		t.Fatalf("body duplicate: %v", err)
	}
}

func TestParseEnvelopeRejectsAnOversizedBody(t *testing.T) {
	body := []byte(`{"k":"` + strings.Repeat("a", MaxEnvelopeBody) + `"}`)
	_, err := parseEnvelope(validEnvelope(body))
	if err == nil {
		t.Fatal("an oversized envelope body must be rejected")
	}
	if !isTooLarge(err) {
		t.Fatalf("expected errTooLarge, got %v", err)
	}
}

func isTooLarge(err error) bool {
	return err == errTooLarge
}

func TestEnvelopeStrictDecodeShapes(t *testing.T) {
	// A JSON array, a missing body, and an empty object are all rejected.
	for _, input := range [][]byte{
		[]byte(`[]`),
		[]byte(`{"version":1}`),
		[]byte(`{}`),
		[]byte(`null`),
	} {
		if _, err := parseEnvelope(input); err == nil {
			t.Fatalf("%s must be rejected", input)
		}
	}
}

func TestDuplicateTopLevelKeyIsDetected(t *testing.T) {
	if key, found := duplicateTopLevelKey([]byte(`{"a":1,"a":2}`)); !found || key != "a" {
		t.Fatalf("duplicate = %q, %v", key, found)
	}
	if _, found := duplicateTopLevelKey([]byte(`{"a":1,"b":{"a":2}}`)); found {
		t.Fatal("a nested duplicate must not be reported as a top-level duplicate")
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(validEnvelope([]byte(`{}`)), &decoded); err != nil {
		t.Fatalf("envelope is not JSON: %v", err)
	}
}

func TestEncReplayKeyIsNamespaced(t *testing.T) {
	key := encReplayKey([]byte{1, 2, 3})
	if !strings.HasPrefix(key, "enc:") {
		t.Fatalf("replay key = %q", key)
	}
	if key == encReplayKey([]byte{3, 2, 1}) {
		t.Fatal("different encapsulated keys must not collide")
	}
}
