package core

import (
	"encoding/json"
	"math/big"
	"net/http"
	"sort"
	"strconv"
	"strings"
)

const (
	maxUsageEntries  = 16
	maxUsageKeyLen   = 32
	maxUsageValueLen = 64
)

// sanitizeUsageMetrics reduces a usage metrics header to a bounded sorted list
// of fixed-size key=value pairs. Only safe identifier characters are kept, and
// only the first 16 entries survive. An empty or unparseable value returns the
// empty string.
func sanitizeUsageMetrics(raw string) string {
	if raw == "" || len(raw) > 4<<10 {
		return ""
	}
	parts := strings.FieldsFunc(raw, func(character rune) bool {
		switch character {
		case ',', ';', ' ', '\t', '\r', '\n':
			return true
		default:
			return false
		}
	})
	entries := make(map[string]string, len(parts))
	for _, part := range parts {
		key, value, ok := strings.Cut(part, "=")
		if !ok || !safeUsageToken(key, maxUsageKeyLen) || !safeUsageToken(value, maxUsageValueLen) {
			continue
		}
		if _, exists := entries[key]; !exists {
			entries[key] = value
		}
		if len(entries) == maxUsageEntries {
			break
		}
	}
	if len(entries) == 0 {
		return ""
	}
	keys := make([]string, 0, len(entries))
	for key := range entries {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys))
	for _, key := range keys {
		pairs = append(pairs, key+"="+entries[key])
	}
	return strings.Join(pairs, ",")
}

func safeUsageToken(value string, limit int) bool {
	if len(value) == 0 || len(value) > limit {
		return false
	}
	for index := 0; index < len(value); index++ {
		character := value[index]
		safe := character >= 'a' && character <= 'z' ||
			character >= 'A' && character <= 'Z' ||
			character >= '0' && character <= '9' ||
			character == '_' || character == '-' || character == '.'
		if !safe {
			return false
		}
	}
	return true
}

// trailerUsage reads the usage metrics trailer after the response body reaches
// EOF. Trailer keys may arrive in any case; the first matching value wins.
func trailerUsage(trailer http.Header) string {
	value, ok := headerValueFold(trailer, HeaderTinfoilUsageMetrics)
	if !ok {
		return ""
	}
	return sanitizeUsageMetrics(value)
}

// requestModel extracts the top-level model string from a request body. A
// missing, non-string, or malformed field is empty. Only the model name is
// returned; the body is never logged or retained.
func requestModel(body []byte) string {
	var payload struct {
		Model *string `json:"model"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Model == nil {
		return ""
	}
	return *payload.Model
}

// usageCostMicros extracts cost_usd from an X-Tinfoil-Usage-Metrics header or
// trailer and converts it to integer micro-USD, rounding up any fractional
// micro. It reports false when the key is absent or unparseable.
func usageCostMicros(header, trailer string) (int64, bool) {
	for _, raw := range []string{header, trailer} {
		value, ok := usageMetricValue(raw, "cost_usd")
		if !ok {
			continue
		}
		if micros, ok := parseCostUSDMicros(value); ok {
			return micros, true
		}
	}
	return 0, false
}

// usageTokenCount extracts a non-negative integer token count from a usage
// metrics header or trailer. It reports false when the key is absent or
// unparseable.
func usageTokenCount(header, trailer, name string) (int64, bool) {
	for _, raw := range []string{header, trailer} {
		value, ok := usageMetricValue(raw, name)
		if !ok || value == "" || len(value) > 19 || !allDigits(value) {
			continue
		}
		count, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			continue
		}
		return count, true
	}
	return 0, false
}

func usageMetricValue(raw, name string) (string, bool) {
	if raw == "" || len(raw) > 4<<10 {
		return "", false
	}
	parts := strings.FieldsFunc(raw, func(character rune) bool {
		switch character {
		case ',', ';', ' ', '\t', '\r', '\n':
			return true
		default:
			return false
		}
	})
	for _, part := range parts {
		key, value, ok := strings.Cut(part, "=")
		if !ok || key != name || value == "" {
			continue
		}
		return value, true
	}
	return "", false
}

// parseCostUSDMicros converts a non-negative decimal USD amount to integer
// micro-USD without floating point. Digits beyond six fractional places round
// the result up by one micro so an unmeasured fractional cost is never zero.
func parseCostUSDMicros(value string) (int64, bool) {
	if value == "" {
		return 0, false
	}
	integerPart, fractionalPart, hasDot := strings.Cut(value, ".")
	if hasDot && strings.Contains(fractionalPart, ".") {
		return 0, false
	}
	if !hasDot {
		fractionalPart = ""
	}
	if integerPart == "" && fractionalPart == "" {
		return 0, false
	}
	if !allDigits(integerPart) || !allDigits(fractionalPart) {
		return 0, false
	}
	if integerPart == "" {
		integerPart = "0"
	}
	padded := fractionalPart
	roundUp := false
	if len(padded) > 6 {
		roundUp = strings.Trim(padded[6:], "0") != ""
		padded = padded[:6]
	}
	padded += strings.Repeat("0", 6-len(padded))
	micros, ok := new(big.Int).SetString(integerPart+padded, 10)
	if !ok {
		return 0, false
	}
	if roundUp {
		micros.Add(micros, big.NewInt(1))
	}
	if !micros.IsInt64() {
		return 0, false
	}
	return micros.Int64(), true
}

func allDigits(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] < '0' || value[index] > '9' {
			return false
		}
	}
	return true
}
