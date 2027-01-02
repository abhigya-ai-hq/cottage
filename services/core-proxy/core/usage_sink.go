package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// UsageSinkTimeout bounds one usage sink call, including dialing, headers,
	// and body.
	UsageSinkTimeout = 5 * time.Second

	usageSinkMaxBody = 64 << 10
)

// UsageRecord is measured usage for one completed request. Optional fields are
// nil when the core did not measure them.
type UsageRecord struct {
	UserID           string
	RequestID        string
	Action           string
	Model            string
	CostMicros       *int64
	PromptTokens     *int64
	CompletionTokens *int64
}

// UsageSink is the generic public usage integration. The core admits a request
// before forwarding it, records measured usage when a billable request
// completes or starts streaming, and releases admission for failures before a
// billable upstream stream is established. The sink implementation owns
// pricing, plans, quotas, and any accounting policy.
type UsageSink interface {
	Admit(ctx context.Context, userID, requestID, action, model string) (allowed bool, err error)
	Record(ctx context.Context, record UsageRecord) error
	Release(ctx context.Context, userID, requestID string) error
}

// HTTPUsageSink talks to an operator-configured usage sink over its public
// HTTP API. The bearer token is sent only in the Authorization header and is
// never included in errors or logs.
type HTTPUsageSink struct {
	baseURL string
	token   string
	client  *http.Client
}

// NewHTTPUsageSink validates baseURL and builds a usage sink client. baseURL
// must be an https URL, or a loopback http URL for local development, with no
// credentials, query, or fragment. A nil client uses a private client with a
// bounded timeout. Redirects are never followed.
func NewHTTPUsageSink(baseURL, token string, client *http.Client) (*HTTPUsageSink, error) {
	if token == "" || strings.ContainsAny(token, "\r\n") {
		return nil, errors.New("usage sink token is required")
	}
	normalized, err := normalizeUsageSinkBase(baseURL)
	if err != nil {
		return nil, err
	}
	if client == nil {
		client = &http.Client{
			Timeout: UsageSinkTimeout,
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				MaxIdleConns:          8,
				IdleConnTimeout:       60 * time.Second,
				ResponseHeaderTimeout: UsageSinkTimeout,
				DisableCompression:    true,
			},
		}
	} else {
		copied := *client
		client = &copied
	}
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		return errors.New("usage sink redirect is not allowed")
	}
	return &HTTPUsageSink{baseURL: normalized, token: token, client: client}, nil
}

func normalizeUsageSinkBase(baseURL string) (string, error) {
	trimmed := strings.TrimSpace(baseURL)
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return "", errors.New("usage sink url is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.Host == "" {
		return "", errors.New("usage sink url is invalid")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || parsed.ForceQuery {
		return "", errors.New("usage sink url is invalid")
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", errors.New("usage sink url is invalid")
	}
	switch scheme {
	case "https":
	case "http":
		if !isLoopbackHost(host) {
			return "", errors.New("usage sink url must use https or a loopback http host")
		}
	default:
		return "", errors.New("usage sink url must use https or a loopback http host")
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

func (m *HTTPUsageSink) Admit(ctx context.Context, userID, requestID, action, model string) (bool, error) {
	var modelValue *string
	if model != "" {
		modelValue = &model
	}
	request := struct {
		UserID    string  `json:"userId"`
		RequestID string  `json:"requestId"`
		Action    string  `json:"action"`
		Model     *string `json:"model"`
	}{UserID: userID, RequestID: requestID, Action: action, Model: modelValue}
	body, err := m.post(ctx, "/v1/admit", request)
	if err != nil {
		return false, err
	}
	defer wipe(body)
	var response struct {
		Allowed *bool `json:"allowed"`
	}
	if err := decodeUsageSinkJSON(body, &response); err != nil || response.Allowed == nil {
		return false, errors.New("usage sink admit response is invalid")
	}
	return *response.Allowed, nil
}

func (m *HTTPUsageSink) Record(ctx context.Context, record UsageRecord) error {
	if record.CostMicros != nil && *record.CostMicros < 0 {
		return errors.New("usage sink cost is invalid")
	}
	if record.PromptTokens != nil && *record.PromptTokens < 0 {
		return errors.New("usage sink token count is invalid")
	}
	if record.CompletionTokens != nil && *record.CompletionTokens < 0 {
		return errors.New("usage sink token count is invalid")
	}
	var modelValue *string
	if record.Model != "" {
		modelValue = &record.Model
	}
	request := struct {
		UserID           string  `json:"userId"`
		RequestID        string  `json:"requestId"`
		Action           string  `json:"action"`
		Model            *string `json:"model"`
		CostMicros       *int64  `json:"costMicros,omitempty"`
		PromptTokens     *int64  `json:"promptTokens,omitempty"`
		CompletionTokens *int64  `json:"completionTokens,omitempty"`
	}{
		UserID:           record.UserID,
		RequestID:        record.RequestID,
		Action:           record.Action,
		Model:            modelValue,
		CostMicros:       record.CostMicros,
		PromptTokens:     record.PromptTokens,
		CompletionTokens: record.CompletionTokens,
	}
	body, err := m.post(ctx, "/v1/record", request)
	if err != nil {
		return err
	}
	defer wipe(body)
	var response struct {
		OK *bool `json:"ok"`
	}
	if err := decodeUsageSinkJSON(body, &response); err != nil || response.OK == nil || !*response.OK {
		return errors.New("usage sink record response is invalid")
	}
	return nil
}

// Release tells the sink that an admitted request finished without a billable
// upstream stream. The sink releases any reservation for the request id.
func (m *HTTPUsageSink) Release(ctx context.Context, userID, requestID string) error {
	request := struct {
		UserID    string `json:"userId"`
		RequestID string `json:"requestId"`
	}{UserID: userID, RequestID: requestID}
	body, err := m.post(ctx, "/v1/release", request)
	if err != nil {
		return err
	}
	defer wipe(body)
	var response struct {
		OK *bool `json:"ok"`
	}
	if err := decodeUsageSinkJSON(body, &response); err != nil || response.OK == nil || !*response.OK {
		return errors.New("usage sink release response is invalid")
	}
	return nil
}

func decodeUsageSinkJSON(body []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("usage sink response has trailing data")
	}
	return nil
}

func (m *HTTPUsageSink) post(ctx context.Context, path string, payload any) ([]byte, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, errors.New("usage sink request could not be encoded")
	}
	defer wipe(encoded)
	callCtx, cancel := context.WithTimeout(ctx, UsageSinkTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodPost, m.baseURL+path, bytes.NewReader(encoded))
	if err != nil {
		return nil, errors.New("usage sink request could not be built")
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+m.token)
	response, err := m.client.Do(request)
	if err != nil {
		var netErr net.Error
		switch {
		case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &netErr) && netErr.Timeout():
			return nil, fmt.Errorf("%w: usage sink timed out", context.DeadlineExceeded)
		case errors.Is(err, context.Canceled):
			return nil, fmt.Errorf("%w: usage sink canceled", context.Canceled)
		default:
			return nil, errors.New("usage sink could not be reached")
		}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		drain(response.Body)
		return nil, fmt.Errorf("usage sink answered %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, usageSinkMaxBody+1))
	if err != nil || len(body) > usageSinkMaxBody {
		wipe(body)
		return nil, errors.New("usage sink response could not be read")
	}
	return body, nil
}

// usageSinkFailureClass reduces a usage sink error to a fixed, token-free class
// for bounded logging.
func usageSinkFailureClass(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		text := err.Error()
		if strings.HasPrefix(text, "usage sink answered ") {
			switch text[len("usage sink answered "):] {
			case "400", "401", "403", "404", "429", "500", "502", "503", "504":
				return "status"
			}
		}
		return "other"
	}
}
