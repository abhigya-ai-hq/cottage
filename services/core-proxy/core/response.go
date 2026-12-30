package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// ResponseHead is the first sealed response frame after a successful upstream
// round trip. It carries the upstream status and the allowlisted headers.
type ResponseHead struct {
	Version int               `json:"version"`
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
}

// ResponseHeaderAllowlist is the set of lowercase response headers that may
// appear in a sealed response head.
var ResponseHeaderAllowlist = map[string]struct{}{
	"content-type":            {},
	"retry-after":             {},
	"x-tinfoil-usage-metrics": {},
}

// newResponseHead builds a response head from an upstream HTTP response.
// Only allowlisted headers that are present are copied, lowercased.
func newResponseHead(status int, header http.Header) ResponseHead {
	head := ResponseHead{
		Version: Version,
		Status:  status,
		Headers: make(map[string]string),
	}
	for name := range ResponseHeaderAllowlist {
		value, ok := headerValueFold(header, name)
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		if value == "" || !validHeaderValue(value) {
			continue
		}
		head.Headers[name] = value
	}
	return head
}

// headerValueFold returns the first value of a header, matching its name case
// insensitively even when a caller built the map with lowercase keys.
func headerValueFold(header http.Header, name string) (string, bool) {
	for key, values := range header {
		if !strings.EqualFold(key, name) || len(values) == 0 {
			continue
		}
		return values[0], true
	}
	return "", false
}

// parseResponseHead decodes and strictly validates a response head frame.
func parseResponseHead(plaintext []byte) (*ResponseHead, error) {
	if duplicate, found := duplicateTopLevelKey(plaintext); found {
		return nil, fmt.Errorf("response head: duplicate key %q", duplicate)
	}
	var wire struct {
		Version int                        `json:"version"`
		Status  int                        `json:"status"`
		Headers map[string]json.RawMessage `json:"headers"`
	}
	decoder := json.NewDecoder(bytes.NewReader(plaintext))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&wire); err != nil {
		return nil, fmt.Errorf("response head: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("response head: trailing data")
	}
	if wire.Version != Version {
		return nil, errUnknownProtocol
	}
	if wire.Status < 100 || wire.Status > 599 {
		return nil, errors.New("response head: status out of range")
	}
	head := ResponseHead{
		Version: wire.Version,
		Status:  wire.Status,
		Headers: make(map[string]string, len(wire.Headers)),
	}
	for name, raw := range wire.Headers {
		if _, ok := ResponseHeaderAllowlist[name]; !ok || name != strings.ToLower(name) {
			return nil, errors.New("response head: header is not allowlisted")
		}
		if len(raw) == 0 || raw[0] != '"' {
			return nil, errors.New("response head: header value must be a string")
		}
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, errors.New("response head: header value must be a string")
		}
		if !validHeaderValue(value) {
			return nil, errors.New("response head: header value is invalid")
		}
		head.Headers[name] = value
	}
	return &head, nil
}

// encode serialises a response head. An empty header map is encoded as `{}`.
func (h ResponseHead) encode() ([]byte, error) {
	if h.Headers == nil {
		h.Headers = make(map[string]string)
	}
	return json.Marshal(h)
}

// validHeaderValue reports whether value is visible ASCII without CR or LF.
func validHeaderValue(value string) bool {
	if len(value) > 8<<10 {
		return false
	}
	for index := 0; index < len(value); index++ {
		character := value[index]
		if character < 0x20 || character > 0x7e {
			return false
		}
	}
	return true
}
