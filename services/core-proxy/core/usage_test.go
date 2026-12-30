package core

import (
	"net/http"
	"strings"
	"testing"
)

func TestSanitizeUsageMetrics(t *testing.T) {
	if got := sanitizeUsageMetrics("completion_tokens=5, prompt_tokens=3"); got != "completion_tokens=5,prompt_tokens=3" {
		t.Fatalf("got %q", got)
	}
	if got := sanitizeUsageMetrics("a=1;a=2"); got != "a=1" {
		t.Fatalf("first duplicate should win: %q", got)
	}
	if got := sanitizeUsageMetrics("bad$key=1,key=bad$value,key=ok,toolong=" + strings.Repeat("x", 65)); got != "key=ok" {
		t.Fatalf("unsafe entries survived: %q", got)
	}
	if got := sanitizeUsageMetrics(""); got != "" {
		t.Fatalf("empty = %q", got)
	}
	if got := sanitizeUsageMetrics(strings.Repeat("a=1,", 40)); len(got) > 0 && strings.Count(got, ",") > maxUsageEntries {
		t.Fatalf("too many entries survived: %q", got)
	}
}

func TestTrailerUsageIsCaseInsensitive(t *testing.T) {
	trailer := http.Header{"X-TINFOIL-USAGE-METRICS": []string{"prompt_tokens=2,completion_tokens=4"}}
	if got := trailerUsage(trailer); got != "completion_tokens=4,prompt_tokens=2" {
		t.Fatalf("trailer usage = %q", got)
	}
	if got := trailerUsage(http.Header{}); got != "" {
		t.Fatalf("missing trailer = %q", got)
	}
}

func TestParseCostUSDMicros(t *testing.T) {
	valid := map[string]int64{
		"0":          0,
		"0.0":        0,
		"0.000001":   1,
		"0.0000001":  1,
		"0.000123":   123,
		"0.0012345":  1235,
		"1":          1000000,
		"1.5":        1500000,
		"12.0000004": 12000001,
		"0.005000":   5000,
	}
	for raw, want := range valid {
		got, ok := parseCostUSDMicros(raw)
		if !ok || got != want {
			t.Fatalf("parseCostUSDMicros(%q) = %d, %v; want %d", raw, got, ok, want)
		}
	}
	for _, raw := range []string{"", ".", "abc", "-0.1", "+0.1", "1e-6", "1.2.3", "0.1x", strings.Repeat("9", 40)} {
		if got, ok := parseCostUSDMicros(raw); ok {
			t.Fatalf("parseCostUSDMicros(%q) = %d; want invalid", raw, got)
		}
	}
}

func TestUsageCostMicros(t *testing.T) {
	if got, ok := usageCostMicros("prompt_tokens=2,cost_usd=0.000123", ""); !ok || got != 123 {
		t.Fatalf("header cost = %d, %v", got, ok)
	}
	if got, ok := usageCostMicros("prompt_tokens=2", "completion_tokens=3;cost_usd=0.000200"); !ok || got != 200 {
		t.Fatalf("trailer cost = %d, %v", got, ok)
	}
	if got, ok := usageCostMicros("cost_usd=bad", "cost_usd=0.000005"); !ok || got != 5 {
		t.Fatalf("fallback cost = %d, %v", got, ok)
	}
	if _, ok := usageCostMicros("prompt_tokens=2", "completion_tokens=3"); ok {
		t.Fatal("missing cost must report false")
	}
	if _, ok := usageCostMicros("cost_usd=not-a-number", ""); ok {
		t.Fatal("unparseable cost must report false")
	}
}

func TestUsageTokenCount(t *testing.T) {
	if got, ok := usageTokenCount("prompt_tokens=2,cost_usd=0.1", "", "prompt_tokens"); !ok || got != 2 {
		t.Fatalf("header tokens = %d, %v", got, ok)
	}
	if got, ok := usageTokenCount("prompt_tokens=bad", "completion_tokens=3;prompt_tokens=4", "prompt_tokens"); !ok || got != 4 {
		t.Fatalf("fallback tokens = %d, %v", got, ok)
	}
	if got, ok := usageTokenCount("", "completion_tokens=3", "completion_tokens"); !ok || got != 3 {
		t.Fatalf("trailer tokens = %d, %v", got, ok)
	}
	for _, raw := range []string{"", "prompt_tokens=-1", "prompt_tokens=abc", "prompt_tokens=1.5", "prompt_tokens=" + strings.Repeat("9", 30)} {
		if got, ok := usageTokenCount(raw, "", "prompt_tokens"); ok {
			t.Fatalf("usageTokenCount(%q) = %d; want invalid", raw, got)
		}
	}
}

func TestRequestModelExtraction(t *testing.T) {
	if got := requestModel([]byte(`{"model":"  confide-core-v1  ","messages":[]}`)); got != "  confide-core-v1  " {
		t.Fatalf("model = %q", got)
	}
	if got := requestModel([]byte(`{"messages":[]}`)); got != "" {
		t.Fatalf("missing model = %q", got)
	}
	if got := requestModel([]byte(`{"model":123}`)); got != "" {
		t.Fatalf("non-string model = %q", got)
	}
	if got := requestModel([]byte(`not json`)); got != "" {
		t.Fatalf("malformed body = %q", got)
	}
}
