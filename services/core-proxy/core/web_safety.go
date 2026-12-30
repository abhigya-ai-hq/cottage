package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Web request and result limits. The values are fixed server-side caps and
// are documented in spec/protocol.md.
const (
	MaxWebSearchBody    = 8 << 10
	MaxWebOpenBody      = 4 << 10
	MaxWebQueryRunes    = 512
	MinWebLimit         = 1
	MaxWebLimit         = 8
	DefaultWebLimit     = 5
	MaxWebURLBytes      = 2048
	MaxWebTitleBytes    = 256
	MaxWebSnippetBytes  = 1024
	MaxWebContentBytes  = 128 << 10
	MaxKagiSearchBytes  = 1 << 20
	MaxKagiExtractBytes = 2 << 20
)

// WebResult is one normalized search result returned by the core.
type WebResult struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet"`
}

// WebSearchRequest is the sealed request body for the web_search route.
type WebSearchRequest struct {
	Version int
	Query   string
	Limit   int
}

// WebOpenRequest is the sealed request body for the web_open route.
type WebOpenRequest struct {
	Version int
	URL     string
}

// WebSearchResponse is the sealed response body for the web_search route.
type WebSearchResponse struct {
	Version int         `json:"version"`
	Results []WebResult `json:"results"`
}

// WebOpenResponse is the sealed response body for the web_open route.
type WebOpenResponse struct {
	Version   int    `json:"version"`
	URL       string `json:"url"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
}

// Web is the search and page-extraction provider used by the sealed web
// routes. KagiClient is the production implementation.
type Web interface {
	Search(ctx context.Context, query string, limit int) (WebSearchResponse, error)
	Open(ctx context.Context, rawURL string) (WebOpenResponse, error)
}

// Sentinel web errors. Handlers map these to fixed sealed error codes and
// messages; provider text and request payloads never travel in an error.
var (
	errWebInvalid     = errors.New("web request is invalid")
	errWebDisabled    = errors.New("web search is unavailable")
	errWebBusy        = errors.New("web provider is busy")
	errWebUnavailable = errors.New("web provider is unavailable")
	errWebRejected    = errors.New("web provider rejected the request")
	errWebTooLarge    = errors.New("web request or response is too large")
)

// kagiSearchResult is the provider result shape before normalization.
type kagiSearchResult struct {
	URL     string `json:"url"`
	Title   string `json:"title"`
	Snippet string `json:"snippet"`
}

func decodeStrictObject(body []byte, target any) error {
	if len(bytes.TrimSpace(body)) == 0 || bytes.TrimSpace(body)[0] != '{' {
		return errWebInvalid
	}
	if !utf8.Valid(body) {
		return errWebInvalid
	}
	if _, found := duplicateTopLevelKey(body); found {
		return errWebInvalid
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return errWebInvalid
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errWebInvalid
	}
	return nil
}

// parseWebSearchRequest validates the sealed web_search request body.
func parseWebSearchRequest(body []byte) (WebSearchRequest, error) {
	if len(body) > MaxWebSearchBody {
		return WebSearchRequest{}, errWebTooLarge
	}
	var wire struct {
		Version int    `json:"version"`
		Query   string `json:"query"`
		Limit   *int   `json:"limit"`
	}
	if err := decodeStrictObject(body, &wire); err != nil {
		return WebSearchRequest{}, err
	}
	if wire.Version != Version {
		return WebSearchRequest{}, errWebInvalid
	}
	query := strings.TrimSpace(wire.Query)
	if query == "" || !utf8.ValidString(query) {
		return WebSearchRequest{}, errWebInvalid
	}
	runes := utf8.RuneCountInString(query)
	if runes < 1 || runes > MaxWebQueryRunes {
		return WebSearchRequest{}, errWebInvalid
	}
	for _, character := range query {
		if unicode.IsControl(character) {
			return WebSearchRequest{}, errWebInvalid
		}
	}
	limit := DefaultWebLimit
	if wire.Limit != nil {
		limit = *wire.Limit
	}
	if limit < MinWebLimit || limit > MaxWebLimit {
		return WebSearchRequest{}, errWebInvalid
	}
	return WebSearchRequest{Version: Version, Query: query, Limit: limit}, nil
}

// parseWebOpenRequest validates the sealed web_open request body and returns
// the normalized public URL.
func parseWebOpenRequest(body []byte) (WebOpenRequest, error) {
	if len(body) > MaxWebOpenBody {
		return WebOpenRequest{}, errWebTooLarge
	}
	var wire struct {
		Version int    `json:"version"`
		URL     string `json:"url"`
	}
	if err := decodeStrictObject(body, &wire); err != nil {
		return WebOpenRequest{}, err
	}
	if wire.Version != Version {
		return WebOpenRequest{}, errWebInvalid
	}
	normalized, err := normalizePublicURL(wire.URL)
	if err != nil {
		return WebOpenRequest{}, errWebInvalid
	}
	return WebOpenRequest{Version: Version, URL: normalized}, nil
}

// normalizePublicURL accepts only a public HTTPS URL and returns its
// normalized form: lowercase scheme and host, no explicit :443, no userinfo,
// no fragment, path and query preserved.
func normalizePublicURL(raw string) (string, error) {
	if raw == "" || len(raw) > MaxWebURLBytes {
		return "", errWebInvalid
	}
	if !utf8.ValidString(raw) {
		return "", errWebInvalid
	}
	for _, character := range raw {
		if character <= 0x20 || character == 0x7f || unicode.IsControl(character) {
			return "", errWebInvalid
		}
	}
	if strings.Contains(raw, "#") {
		return "", errWebInvalid
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", errWebInvalid
	}
	if parsed.Opaque != "" || parsed.User != nil {
		return "", errWebInvalid
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return "", errWebInvalid
	}
	if parsed.Fragment != "" || parsed.RawFragment != "" {
		return "", errWebInvalid
	}
	hostname := parsed.Hostname()
	if hostname == "" {
		return "", errWebInvalid
	}
	if port := parsed.Port(); port != "" && port != "443" {
		return "", errWebInvalid
	}
	// Reject an explicit malformed port or any trailing colon without a valid
	// default port.
	if strings.HasSuffix(parsed.Host, ":") {
		return "", errWebInvalid
	}
	lowerHost := strings.ToLower(hostname)
	if !isASCII(lowerHost) {
		return "", errWebInvalid
	}
	if addr, err := netip.ParseAddr(lowerHost); err == nil {
		if !isPublicAddr(addr) {
			return "", errWebInvalid
		}
	} else {
		if !validPublicHostname(lowerHost) {
			return "", errWebInvalid
		}
	}
	normalized := *parsed
	normalized.Scheme = "https"
	if strings.Contains(lowerHost, ":") {
		normalized.Host = "[" + lowerHost + "]"
	} else {
		normalized.Host = lowerHost
	}
	normalized.User = nil
	normalized.Fragment = ""
	normalized.RawFragment = ""
	value := normalized.String()
	if len(value) == 0 || len(value) > MaxWebURLBytes {
		return "", errWebInvalid
	}
	return value, nil
}

func isASCII(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] >= 0x80 {
			return false
		}
	}
	return true
}

func isPublicAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	if addr.Is4In6() {
		addr = addr.Unmap()
	}
	if addr.Zone() != "" {
		return false
	}
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsUnspecified() || addr.IsInterfaceLocalMulticast() {
		return false
	}
	// Explicit special-purpose ranges, including CGNAT and documentation
	// ranges, on top of the standard-library public check.
	for _, prefix := range blockedAddrPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

var blockedAddrPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("fec0::/10"),
	netip.MustParsePrefix("ff00::/8"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001:db8::/32"),
}

var blockedHostnames = []string{
	"localhost",
	".localhost",
	".local",
	".internal",
	".lan",
	".home.arpa",
	".test",
	".invalid",
}

func validPublicHostname(host string) bool {
	if host == "" || len(host) > 253 || strings.HasSuffix(host, ".") || strings.HasPrefix(host, ".") {
		return false
	}
	if !strings.Contains(host, ".") {
		return false
	}
	for _, blocked := range blockedHostnames {
		if blocked == "localhost" {
			if host == "localhost" {
				return false
			}
			continue
		}
		if strings.HasSuffix(host, blocked) {
			return false
		}
	}
	if host == "home.arpa" {
		return false
	}
	allNumeric := true
	for index := 0; index < len(host); index++ {
		character := host[index]
		if character != '.' && (character < '0' || character > '9') {
			allNumeric = false
			break
		}
	}
	if allNumeric {
		// A dotted numeric host that is not a public IPv4 literal must not
		// slip through as a hostname.
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if label == "" || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for index := 0; index < len(label); index++ {
			character := label[index]
			valid := character >= 'a' && character <= 'z' ||
				character >= '0' && character <= '9' ||
				character == '-'
			if !valid {
				return false
			}
		}
	}
	return true
}

// truncateUTF8 cuts value to at most maxBytes without splitting a UTF-8 rune.
// The boolean reports whether the value was truncated.
func truncateUTF8(value string, maxBytes int) (string, bool) {
	if !utf8.ValidString(value) {
		value = strings.ToValidUTF8(value, "\uFFFD")
	}
	if maxBytes <= 0 {
		return "", len(value) > 0
	}
	if len(value) <= maxBytes {
		return value, false
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut], true
}

// normalizeResults filters, normalizes, deduplicates, truncates, and bounds
// provider search results.
func normalizeResults(raw []kagiSearchResult, limit int) []WebResult {
	if limit < MinWebLimit {
		limit = MinWebLimit
	}
	if limit > MaxWebLimit {
		limit = MaxWebLimit
	}
	results := make([]WebResult, 0, limit)
	seen := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		if len(results) >= limit {
			break
		}
		normalizedURL, err := normalizePublicURL(item.URL)
		if err != nil {
			continue
		}
		if _, duplicate := seen[normalizedURL]; duplicate {
			continue
		}
		title := strings.TrimSpace(item.Title)
		if title == "" {
			continue
		}
		title, _ = truncateUTF8(title, MaxWebTitleBytes)
		snippet := strings.TrimSpace(item.Snippet)
		snippet, _ = truncateUTF8(snippet, MaxWebSnippetBytes)
		seen[normalizedURL] = struct{}{}
		results = append(results, WebResult{
			Title:   title,
			URL:     normalizedURL,
			Snippet: snippet,
		})
	}
	return results
}
