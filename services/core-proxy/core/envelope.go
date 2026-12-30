package core

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// MaxEnvelopeBody bounds the OpenAI object inside a sealed envelope. It leaves
// room for the envelope fields and the AEAD tag under MaxSealedRequest, so a
// body that is too large is caught here rather than after the whole envelope is
// allocated.
const MaxEnvelopeBody = MaxSealedRequest - 4096

// requestEnvelope is the sealed request payload.
type requestEnvelope struct {
	Version   int             `json:"version"`
	RequestID string          `json:"request_id"`
	IssuedAt  int64           `json:"issued_at"`
	Token     string          `json:"token"`
	Route     string          `json:"route"`
	Body      json.RawMessage `json:"body"`
}

// parseEnvelope decodes a sealed request envelope.
//
// The envelope is strict: unknown fields are rejected, a duplicate top-level
// key is rejected, and trailing data after the object is rejected. The body
// itself stays opaque: it is the client's JSON and is forwarded byte for byte.
func parseEnvelope(plaintext []byte) (*requestEnvelope, error) {
	if duplicate, found := duplicateTopLevelKey(plaintext); found {
		return nil, fmt.Errorf("envelope: duplicate key %q", duplicate)
	}
	decoder := json.NewDecoder(bytes.NewReader(plaintext))
	decoder.DisallowUnknownFields()
	var envelope requestEnvelope
	if err := decoder.Decode(&envelope); err != nil {
		return nil, fmt.Errorf("envelope: %w", err)
	}
	// A second value after the object is trailing data. Decoding again is the
	// only reliable check: `Decoder.More` only reports an unfinished array or
	// object, so `{"a":1}}` would slip through it.
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("envelope: trailing data")
	}
	if envelope.Version != Version {
		return nil, errUnknownProtocol
	}
	if !isUUID(envelope.RequestID) {
		return nil, errors.New("request id must be a UUID")
	}
	if len(envelope.Token) == 0 || len(envelope.Token) > MaxTokenLen {
		return nil, errors.New("token length out of range")
	}
	if _, err := parseRoute(envelope.Route); err != nil {
		return nil, err
	}
	if len(envelope.Body) == 0 || envelope.Body[0] != '{' {
		return nil, errors.New("body must be a JSON object")
	}
	if len(envelope.Body) > MaxEnvelopeBody {
		return nil, errTooLarge
	}
	return &envelope, nil
}

// duplicateTopLevelKey reports the first repeated key in a JSON object.
func duplicateTopLevelKey(data []byte) (string, bool) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return "", false
	}
	seen := make(map[string]struct{}, 8)
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return "", false
		}
		key, ok := keyToken.(string)
		if !ok {
			return "", false
		}
		if _, duplicate := seen[key]; duplicate {
			return key, true
		}
		seen[key] = struct{}{}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return "", false
		}
	}
	return "", false
}

// encReplayKey names an accepted HPKE encapsulated key in the single-use `enc`
// set.
func encReplayKey(enc []byte) string {
	return "enc:" + encodeBase64URL(enc)
}

// buildEnvelope assembles the envelope plaintext around an unmodified body.
// The body is inserted byte for byte, never re-serialised.
func buildEnvelope(route Route, requestID string, issuedAt int64, token string, body []byte) ([]byte, error) {
	if !route.valid() {
		return nil, errors.New("route is not supported")
	}
	if !isUUID(requestID) {
		return nil, errors.New("request id must be a UUID")
	}
	if len(token) == 0 || len(token) > MaxTokenLen {
		return nil, errors.New("token length out of range")
	}
	for index := 0; index < len(token); index++ {
		character := token[index]
		safe := character >= 'a' && character <= 'z' ||
			character >= 'A' && character <= 'Z' ||
			character >= '0' && character <= '9' ||
			character == '-' || character == '_' || character == '.'
		if !safe {
			return nil, errors.New("token contains an unsafe character")
		}
	}
	if len(body) == 0 || body[0] != '{' {
		return nil, errors.New("body must be a JSON object")
	}
	head := fmt.Sprintf(
		`{"version":%d,"request_id":"%s","issued_at":%d,"token":"%s","route":"%s","body":`,
		Version, requestID, issuedAt, token, route,
	)
	envelope := make([]byte, 0, len(head)+len(body)+1)
	envelope = append(envelope, head...)
	envelope = append(envelope, body...)
	envelope = append(envelope, '}')
	if len(envelope) > MaxSealedRequest {
		return nil, errTooLarge
	}
	return envelope, nil
}

// isUUID reports whether value is a canonical lowercase UUID string.
func isUUID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for index := 0; index < len(value); index++ {
		character := value[index]
		switch index {
		case 8, 13, 18, 23:
			if character != '-' {
				return false
			}
			continue
		}
		isHex := character >= '0' && character <= '9' || character >= 'a' && character <= 'f'
		if !isHex {
			return false
		}
	}
	return true
}

// newUUID returns a version 4 UUID string.
func newUUID() (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	bytes[6] = bytes[6]&0x0f | 0x40
	bytes[8] = bytes[8]&0x3f | 0x80
	return fmt.Sprintf(
		"%x-%x-%x-%x-%x",
		bytes[0:4], bytes[4:6], bytes[6:8], bytes[8:10], bytes[10:16],
	), nil
}

// sealedError is the last frame of a failed request.
type sealedError struct {
	Version int             `json:"version"`
	Error   sealedErrorBody `json:"error"`
}

type sealedErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Status  int    `json:"status"`
}

func newSealedError(code, message string, status int) sealedError {
	return sealedError{
		Version: Version,
		Error:   sealedErrorBody{Code: code, Message: message, Status: status},
	}
}

func (e sealedError) bytes() []byte {
	encoded, err := json.Marshal(e)
	if err != nil {
		return []byte(`{"version":1,"error":{"code":"internal","message":"sealed error encoding failed","status":500}}`)
	}
	return encoded
}
