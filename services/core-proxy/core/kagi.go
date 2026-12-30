package core

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// DefaultKagiBaseURL is the release Kagi API v1 base URL.
const DefaultKagiBaseURL = "https://kagi.com/api/v1"

const (
	kagiSearchTimeout   = 10 * time.Second
	kagiExtractTimeout  = 15 * time.Second
	kagiProviderTimeout = 10
)

// KagiClient is the clean-room Kagi API v1 provider for search and extract.
// The API key lives only in this process and is never logged or returned.
type KagiClient struct {
	apiKey  string
	baseURL string
	client  *http.Client
}

// NewKagiClient validates the API key and base URL and builds the provider.
// Base URLs must be HTTPS, or HTTP only on a loopback host for the dev mock,
// with no credentials, query, or fragment.
func NewKagiClient(apiKey, baseURL string, httpClient *http.Client) (*KagiClient, error) {
	if apiKey == "" || strings.ContainsAny(apiKey, "\r\n") || strings.TrimSpace(apiKey) == "" {
		return nil, errors.New("kagi api key is required")
	}
	normalizedBase, err := normalizeKagiBaseURL(baseURL)
	if err != nil {
		return nil, err
	}
	var client *http.Client
	if httpClient != nil {
		client = &http.Client{
			Transport: httpClient.Transport,
			Jar:       httpClient.Jar,
			Timeout:   httpClient.Timeout,
		}
	} else {
		client = &http.Client{
			Transport: &http.Transport{
				MaxIdleConns:        16,
				IdleConnTimeout:     60 * time.Second,
				TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
				DisableCompression:  true,
				TLSHandshakeTimeout: 10 * time.Second,
			},
		}
	}
	// Never follow a redirect: the bearer key and request payload must only
	// go to the configured Kagi base URL.
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &KagiClient{
		apiKey:  apiKey,
		baseURL: normalizedBase,
		client:  client,
	}, nil
}

func normalizeKagiBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return "", errors.New("kagi base url is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.Host == "" {
		return "", errors.New("kagi base url is invalid")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || parsed.ForceQuery {
		return "", errors.New("kagi base url is invalid")
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", errors.New("kagi base url is invalid")
	}
	switch scheme {
	case "https":
	case "http":
		if !isLoopbackHost(host) {
			return "", errors.New("kagi base url must use https or a loopback http host")
		}
	default:
		return "", errors.New("kagi base url must use https or a loopback http host")
	}
	parsed.Scheme = scheme
	if port := parsed.Port(); port != "" {
		parsed.Host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		parsed.Host = "[" + host + "]"
	} else {
		parsed.Host = host
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	return parsed.String(), nil
}

func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return addr.IsLoopback()
}

// kagiSearchRequest is the search API v1 body.
type kagiSearchRequest struct {
	Query    string `json:"query"`
	Workflow string `json:"workflow"`
	Format   string `json:"format"`
	Limit    int    `json:"limit"`
}

type kagiExtractPage struct {
	URL string `json:"url"`
}

// kagiExtractRequest is the extract API v1 body.
type kagiExtractRequest struct {
	Pages   []kagiExtractPage `json:"pages"`
	Format  string            `json:"format"`
	Timeout int               `json:"timeout"`
}

type kagiSearchEnvelope struct {
	Meta json.RawMessage `json:"meta"`
	Data *struct {
		Search *[]kagiSearchResult `json:"search"`
	} `json:"data"`
}

type kagiExtractEnvelope struct {
	Meta json.RawMessage `json:"meta"`
	Data *[]struct {
		URL      string  `json:"url"`
		Markdown *string `json:"markdown"`
		Error    string  `json:"error"`
	} `json:"data"`
	Errors []json.RawMessage `json:"errors"`
}

// Search calls Kagi Search API v1 and returns normalized public results.
func (k *KagiClient) Search(ctx context.Context, query string, limit int) (WebSearchResponse, error) {
	if k == nil || k.client == nil || k.apiKey == "" {
		return WebSearchResponse{}, errWebDisabled
	}
	payload, err := json.Marshal(kagiSearchRequest{
		Query:    query,
		Workflow: "search",
		Format:   "json",
		Limit:    limit,
	})
	if err != nil {
		return WebSearchResponse{}, errWebInvalid
	}
	requestCtx, cancel := context.WithTimeout(ctx, kagiSearchTimeout)
	defer cancel()
	body, err := k.do(requestCtx, "/search", payload, MaxKagiSearchBytes)
	if err != nil {
		return WebSearchResponse{}, err
	}
	raw, err := parseKagiSearchResults(body)
	if err != nil {
		return WebSearchResponse{}, errWebRejected
	}
	return WebSearchResponse{
		Version: Version,
		Results: normalizeResults(raw, limit),
	}, nil
}

// Open calls Kagi Extract API v1 for one URL and returns bounded UTF-8 page
// content.
func (k *KagiClient) Open(ctx context.Context, rawURL string) (WebOpenResponse, error) {
	if k == nil || k.client == nil || k.apiKey == "" {
		return WebOpenResponse{}, errWebDisabled
	}
	payload, err := json.Marshal(kagiExtractRequest{
		Pages:   []kagiExtractPage{{URL: rawURL}},
		Format:  "json",
		Timeout: kagiProviderTimeout,
	})
	if err != nil {
		return WebOpenResponse{}, errWebInvalid
	}
	requestCtx, cancel := context.WithTimeout(ctx, kagiExtractTimeout)
	defer cancel()
	body, err := k.do(requestCtx, "/extract", payload, MaxKagiExtractBytes)
	if err != nil {
		return WebOpenResponse{}, err
	}
	content, err := parseKagiExtract(body)
	if err != nil {
		return WebOpenResponse{}, errWebRejected
	}
	truncatedContent, truncated := truncateUTF8(content, MaxWebContentBytes)
	return WebOpenResponse{
		Version:   Version,
		URL:       rawURL,
		Content:   truncatedContent,
		Truncated: truncated,
	}, nil
}

func (k *KagiClient) do(ctx context.Context, path string, payload []byte, maxResponseBytes int) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, k.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return nil, errWebUnavailable
	}
	request.Header.Set("Authorization", "Bearer "+k.apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")
	response, err := k.client.Do(request)
	if err != nil {
		return nil, errWebUnavailable
	}
	defer response.Body.Close()
	switch {
	case response.StatusCode >= http.StatusOK && response.StatusCode < http.StatusMultipleChoices:
	case response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden:
		return nil, errWebDisabled
	case response.StatusCode == http.StatusTooManyRequests:
		return nil, errWebBusy
	case response.StatusCode >= http.StatusInternalServerError:
		return nil, errWebUnavailable
	default:
		return nil, errWebRejected
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(maxResponseBytes)+1))
	if err != nil {
		return nil, errWebUnavailable
	}
	if len(body) > maxResponseBytes {
		return nil, errWebTooLarge
	}
	return body, nil
}

func decodeKagiResponse(body []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	if err := decoder.Decode(target); err != nil {
		return errWebRejected
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errWebRejected
	}
	return nil
}

func parseKagiSearchResults(body []byte) ([]kagiSearchResult, error) {
	var envelope kagiSearchEnvelope
	if err := decodeKagiResponse(body, &envelope); err != nil {
		return nil, err
	}
	if envelope.Data == nil || envelope.Data.Search == nil {
		return nil, errWebRejected
	}
	return *envelope.Data.Search, nil
}

func parseKagiExtract(body []byte) (string, error) {
	var envelope kagiExtractEnvelope
	if err := decodeKagiResponse(body, &envelope); err != nil {
		return "", err
	}
	if len(envelope.Errors) > 0 || envelope.Data == nil || len(*envelope.Data) == 0 {
		return "", errWebRejected
	}
	page := (*envelope.Data)[0]
	if page.Error != "" || page.Markdown == nil {
		return "", errWebRejected
	}
	return *page.Markdown, nil
}
