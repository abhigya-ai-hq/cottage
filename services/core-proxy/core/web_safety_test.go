package core

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestParseWebSearchRequest(t *testing.T) {
	valid, err := parseWebSearchRequest([]byte(`{"version":1,"query":"  rust hpke  "}`))
	if err != nil {
		t.Fatalf("valid request: %v", err)
	}
	if valid.Query != "rust hpke" || valid.Limit != 5 || valid.Version != 1 {
		t.Fatalf("parsed = %+v", valid)
	}
	withLimit, err := parseWebSearchRequest([]byte(`{"version":1,"query":"rust hpke","limit":8}`))
	if err != nil || withLimit.Limit != 8 {
		t.Fatalf("limit request = %+v, %v", withLimit, err)
	}
	exact := strings.Repeat("a", MaxWebQueryRunes)
	withRunes, err := parseWebSearchRequest([]byte(`{"version":1,"query":"` + strings.Repeat("é", MaxWebQueryRunes) + `"}`))
	if err != nil || utf8.RuneCountInString(withRunes.Query) != MaxWebQueryRunes {
		t.Fatalf("multibyte 512-rune query rejected: %v", err)
	}
	_ = exact

	invalid := []string{
		`not json`,
		`[]`,
		`{"version":1,"query":"ok","unknown":true}`,
		`{"version":1,"query":"ok"} {}`,
		`{"version":1,"query":"ok"}{}`,
		`{"version":1,"query":"ok","query":"ok"}`,
		`{"version":2,"query":"ok"}`,
		`{"version":1}`,
		`{"version":1,"query":""}`,
		`{"version":1,"query":"   "}`,
		`{"version":1,"query":"` + strings.Repeat("a", MaxWebQueryRunes+1) + `"}`,
		`{"version":1,"query":"bad\u0000query"}`,
		`{"version":1,"query":"bad\nquery"}`,
		`{"version":1,"query":"bad\u007fquery"}`,
		`{"version":1,"query":"ok","limit":0}`,
		`{"version":1,"query":"ok","limit":9}`,
		`{"version":1,"query":"ok","limit":"5"}`,
	}
	for _, body := range invalid {
		if _, err := parseWebSearchRequest([]byte(body)); !errors.Is(err, errWebInvalid) {
			t.Errorf("body %q: err = %v, want errWebInvalid", body, err)
		}
	}
	tooLarge := []byte(`{"version":1,"query":"` + strings.Repeat("a", MaxWebSearchBody) + `"}`)
	if _, err := parseWebSearchRequest(tooLarge); !errors.Is(err, errWebTooLarge) {
		t.Fatalf("oversized search body err = %v, want errWebTooLarge", err)
	}
}

func TestParseWebOpenRequest(t *testing.T) {
	request, err := parseWebOpenRequest([]byte(`{"version":1,"url":"HTTPS://Example.COM:443/Path?A=1"}`))
	if err != nil {
		t.Fatalf("valid open: %v", err)
	}
	if request.URL != "https://example.com/Path?A=1" {
		t.Fatalf("normalized url = %q", request.URL)
	}
	invalid := []string{
		`not json`,
		`{"version":1}`,
		`{"version":2,"url":"https://example.com/"}`,
		`{"version":1,"url":"https://example.com/","extra":1}`,
		`{"version":1,"url":"https://example.com/"} {}`,
		`{"version":1,"url":"http://example.com/"}`,
		`{"version":1,"url":"https://127.0.0.1/"}`,
		`{"version":1,"url":"https://[::1]/"}`,
		`{"version":1,"url":"https://example.com:8443/"}`,
	}
	for _, body := range invalid {
		if _, err := parseWebOpenRequest([]byte(body)); !errors.Is(err, errWebInvalid) {
			t.Errorf("body %q: err = %v, want errWebInvalid", body, err)
		}
	}
	tooLarge := []byte(`{"version":1,"url":"https://example.com/` + strings.Repeat("a", MaxWebOpenBody) + `"}`)
	if _, err := parseWebOpenRequest(tooLarge); !errors.Is(err, errWebTooLarge) {
		t.Fatalf("oversized open body err = %v, want errWebTooLarge", err)
	}
}

func TestNormalizePublicURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"https://example.com", "https://example.com"},
		{"HTTPS://EXAMPLE.COM/", "https://example.com/"},
		{"https://Example.com:443/Path/To?q=1&b=2", "https://example.com/Path/To?q=1&b=2"},
		{"https://sub.example.com/a%20b", "https://sub.example.com/a%20b"},
		{"https://1.1.1.1/resolve", "https://1.1.1.1/resolve"},
		{"https://[2606:4700:4700::1111]/", "https://[2606:4700:4700::1111]/"},
		{"https://example.com/" + strings.Repeat("a", 100), "https://example.com/" + strings.Repeat("a", 100)},
	}
	for _, testCase := range valid {
		got, err := normalizePublicURL(testCase.in)
		if err != nil {
			t.Errorf("%q: unexpected error %v", testCase.in, err)
			continue
		}
		if got != testCase.want {
			t.Errorf("%q: got %q, want %q", testCase.in, got, testCase.want)
		}
	}

	invalid := []string{
		"",
		"example.com",
		"http://example.com/",
		"ftp://example.com/",
		"javascript:alert(1)",
		"https:example.com",
		"https://user:pass@example.com/",
		"https://user@example.com/",
		"https://example.com/#frag",
		"https://example.com/#",
		"https://example.com:8443/",
		"https://example.com:",
		"https://localhost/",
		"https://app.localhost/",
		"https://printer.local/",
		"https://metadata.google.internal/",
		"https://router.lan/",
		"https://nas.home.arpa/",
		"https://site.test/",
		"https://site.invalid/",
		"https://intranet/",
		"https://example.com./",
		"https://exa_mple.com/",
		"https://exämple.com/",
		"https://999.1.1.1/",
		"https://0177.0.0.1/",
		"https://127.0.0.1/",
		"https://10.0.0.1/",
		"https://172.16.5.4/",
		"https://192.168.1.1/",
		"https://169.254.169.254/latest/meta-data/",
		"https://100.64.0.1/",
		"https://0.0.0.0/",
		"https://224.0.0.1/",
		"https://240.0.0.1/",
		"https://255.255.255.255/",
		"https://198.51.100.1/",
		"https://[::1]/",
		"https://[::]/",
		"https://[::7f00:1]/",
		"https://[::c0a8:101]/",
		"https://[::a00:1]/",
		"https://[::169.254.169.254]/",
		"https://[2002:7f00:1::]/",
		"https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
		"https://[fc00::1]/",
		"https://[fd12:3456::1]/",
		"https://[fe80::1]/",
		"https://[ff02::1]/",
		"https://[::ffff:127.0.0.1]/",
		"https://[::ffff:169.254.169.254]/",
		"https://example.com/bad path",
		"https://example.com/\x00",
		"https://example.com/" + strings.Repeat("a", MaxWebURLBytes),
	}
	for _, raw := range invalid {
		if got, err := normalizePublicURL(raw); err == nil {
			t.Errorf("%q: expected rejection, got %q", raw, got)
		}
	}
}

func TestNormalizeResults(t *testing.T) {
	longTitle := strings.Repeat("é", 200)   // 400 bytes
	longSnippet := strings.Repeat("日", 400) // 1200 bytes
	raw := []kagiSearchResult{
		{URL: "https://Example.com:443/a", Title: "  First  ", Snippet: " one "},
		{URL: "https://example.com/a", Title: "Duplicate", Snippet: "dup"},
		{URL: "http://insecure.example/", Title: "Insecure", Snippet: "drop"},
		{URL: "https://127.0.0.1/", Title: "Loopback", Snippet: "drop"},
		{URL: "https://example.org/", Title: "   ", Snippet: "drop empty title"},
		{URL: "https://example.net/", Title: longTitle, Snippet: longSnippet},
		{URL: "https://example.io/", Title: "Fourth", Snippet: "beyond limit"},
	}
	results := normalizeResults(raw, 2)
	if len(results) != 2 {
		t.Fatalf("results = %d, want 2: %+v", len(results), results)
	}
	for _, result := range results {
		if result.URL == "https://example.io/" {
			t.Fatal("result beyond the limit was returned")
		}
	}
	if results[0].URL != "https://example.com/a" || results[0].Title != "First" || results[0].Snippet != "one" {
		t.Fatalf("first result = %+v", results[0])
	}
	if len(results[1].Title) > MaxWebTitleBytes || !utf8.ValidString(results[1].Title) {
		t.Fatalf("title not bounded on a UTF-8 boundary: %d", len(results[1].Title))
	}
	if len(results[1].Snippet) > MaxWebSnippetBytes || !utf8.ValidString(results[1].Snippet) {
		t.Fatalf("snippet not bounded on a UTF-8 boundary: %d", len(results[1].Snippet))
	}
	empty := normalizeResults(nil, 5)
	if empty == nil || len(empty) != 0 {
		t.Fatalf("empty results = %#v", empty)
	}
	bounded := normalizeResults(raw, 99)
	if len(bounded) > MaxWebLimit {
		t.Fatalf("results = %d, want <= %d", len(bounded), MaxWebLimit)
	}
}

func TestTruncateUTF8(t *testing.T) {
	value := "aé日b" // 1 + 2 + 3 + 1 bytes
	cases := []struct {
		max       int
		want      string
		truncated bool
	}{
		{0, "", true},
		{1, "a", true},
		{2, "a", true},
		{3, "aé", true},
		{5, "aé", true},
		{6, "aé日", true},
		{7, value, false},
		{100, value, false},
	}
	for _, testCase := range cases {
		got, truncated := truncateUTF8(value, testCase.max)
		if got != testCase.want || truncated != testCase.truncated {
			t.Errorf("truncateUTF8(%q, %d) = %q, %v; want %q, %v", value, testCase.max, got, truncated, testCase.want, testCase.truncated)
		}
		if !utf8.ValidString(got) {
			t.Errorf("truncateUTF8(%q, %d) returned invalid UTF-8", value, testCase.max)
		}
	}
}
