package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
)

const (
	// HeaderTinfoilModel tells the upstream which model the request names.
	HeaderTinfoilModel = "X-Tinfoil-Model"
	// HeaderTinfoilMaxOutputTokens bounds chat completion output.
	HeaderTinfoilMaxOutputTokens = "X-Tinfoil-Max-Output-Tokens"
	// HeaderTinfoilCompletionCount asks for one chat completion.
	HeaderTinfoilCompletionCount = "X-Tinfoil-Completion-Count"
	// HeaderTinfoilRequestUsageMetrics asks the upstream for usage metrics.
	HeaderTinfoilRequestUsageMetrics = "X-Tinfoil-Request-Usage-Metrics"
	// HeaderTinfoilUsageMetrics carries usage metrics on the response.
	HeaderTinfoilUsageMetrics = "X-Tinfoil-Usage-Metrics"

	// EnvMaxOutputTokens overrides the chat max output token hint.
	EnvMaxOutputTokens = "COTTAGE_MAX_OUTPUT_TOKENS"
	// DefaultMaxOutputTokens is the default chat max output token hint.
	DefaultMaxOutputTokens = 1024
)

// readMaxOutputTokens parses COTTAGE_MAX_OUTPUT_TOKENS. An unset value uses the
// protocol default; an invalid configured value fails startup.
func readMaxOutputTokens() (int, error) {
	raw := strings.TrimSpace(os.Getenv(EnvMaxOutputTokens))
	if raw == "" {
		return DefaultMaxOutputTokens, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", EnvMaxOutputTokens)
	}
	return value, nil
}

// applyUpstreamHints restores the Tinfoil request hints. The model hint comes
// from the request body's model string when it is present. Chat-only hints are
// never sent on the models or speech routes.
func applyUpstreamHints(request *http.Request, route Route, body []byte, maxOutputTokens int) {
	request.Header.Set("Accept-Encoding", "identity")
	if model := bodyModel(body); model != "" {
		request.Header.Set(HeaderTinfoilModel, model)
	}
	if route == RouteChat {
		request.Header.Set(HeaderTinfoilMaxOutputTokens, strconv.Itoa(maxOutputTokens))
		request.Header.Set(HeaderTinfoilCompletionCount, "1")
		request.Header.Set(HeaderTinfoilRequestUsageMetrics, "true")
	}
}

// bodyModel extracts a safe model name from a JSON object body.
func bodyModel(body []byte) string {
	var envelope struct {
		Model *string `json:"model"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil || envelope.Model == nil {
		return ""
	}
	model := *envelope.Model
	if len(model) == 0 || len(model) > 256 {
		return ""
	}
	for index := 0; index < len(model); index++ {
		character := model[index]
		if character < 0x20 || character > 0x7e {
			return ""
		}
	}
	return model
}

// errInvalidMaxOutputTokens reports a configured hint that is out of range.
var errInvalidMaxOutputTokens = errors.New("max output tokens must be positive")
