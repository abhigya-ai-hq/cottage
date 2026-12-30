package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

// rejectDuplicateJSONKeys scans a complete JSON document and rejects duplicate
// object keys at every nesting level. The standard decoder's map targets keep
// only the last value for a duplicate key, which would let a manifest or
// signature sidecar mean different things to different verifiers.
func rejectDuplicateJSONKeys(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := scanJSONValue(decoder, 0); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		if err == nil {
			return fmt.Errorf("trailing data after JSON value")
		}
		return fmt.Errorf("invalid JSON")
	}
	return nil
}

func scanJSONValue(decoder *json.Decoder, depth int) error {
	if depth > 256 {
		return fmt.Errorf("JSON nesting too deep")
	}
	token, err := decoder.Token()
	if err != nil {
		return fmt.Errorf("invalid JSON")
	}
	delimiter, isDelimiter := token.(json.Delim)
	if !isDelimiter {
		return nil
	}
	switch delimiter {
	case '{':
		seen := make(map[string]struct{})
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return fmt.Errorf("invalid JSON")
			}
			key, ok := keyToken.(string)
			if !ok {
				return fmt.Errorf("invalid JSON")
			}
			if _, duplicate := seen[key]; duplicate {
				return fmt.Errorf("duplicate object key %q", key)
			}
			seen[key] = struct{}{}
			if err := scanJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		closing, err := decoder.Token()
		if err != nil {
			return fmt.Errorf("invalid JSON")
		}
		if closeDelimiter, ok := closing.(json.Delim); !ok || closeDelimiter != '}' {
			return fmt.Errorf("invalid JSON")
		}
	case '[':
		for decoder.More() {
			if err := scanJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		closing, err := decoder.Token()
		if err != nil {
			return fmt.Errorf("invalid JSON")
		}
		if closeDelimiter, ok := closing.(json.Delim); !ok || closeDelimiter != ']' {
			return fmt.Errorf("invalid JSON")
		}
	default:
		return fmt.Errorf("invalid JSON")
	}
	return nil
}
