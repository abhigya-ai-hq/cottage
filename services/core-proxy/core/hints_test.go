package core

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReadMaxOutputTokens(t *testing.T) {
	t.Setenv(EnvMaxOutputTokens, "")
	if got, err := readMaxOutputTokens(); err != nil || got != DefaultMaxOutputTokens {
		t.Fatalf("default = %d, %v", got, err)
	}
	t.Setenv(EnvMaxOutputTokens, "2048")
	if got, err := readMaxOutputTokens(); err != nil || got != 2048 {
		t.Fatalf("configured = %d, %v", got, err)
	}
	for _, bad := range []string{"0", "-1", "abc", "1.5"} {
		t.Setenv(EnvMaxOutputTokens, bad)
		if _, err := readMaxOutputTokens(); err == nil {
			t.Fatalf("%q must be rejected", bad)
		}
	}
}

func TestApplyUpstreamHints(t *testing.T) {
	body := []byte(`{"model":"confide-core-v1","stream":true}`)
	chat := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	applyUpstreamHints(chat, RouteChat, body, 2048)
	if chat.Header.Get(HeaderTinfoilModel) != "confide-core-v1" {
		t.Fatalf("model hint = %q", chat.Header.Get(HeaderTinfoilModel))
	}
	if chat.Header.Get(HeaderTinfoilMaxOutputTokens) != "2048" ||
		chat.Header.Get(HeaderTinfoilCompletionCount) != "1" ||
		chat.Header.Get(HeaderTinfoilRequestUsageMetrics) != "true" {
		t.Fatalf("chat hints = %v", chat.Header)
	}
	if chat.Header.Get("Accept-Encoding") != "identity" {
		t.Fatalf("accept-encoding = %q", chat.Header.Get("Accept-Encoding"))
	}

	for _, route := range []Route{RouteModels, RouteSpeech} {
		request := httptest.NewRequest(http.MethodPost, route.Path(), nil)
		applyUpstreamHints(request, route, body, 2048)
		if request.Header.Get(HeaderTinfoilModel) != "confide-core-v1" {
			t.Fatalf("%s model hint = %q", route, request.Header.Get(HeaderTinfoilModel))
		}
		for _, header := range []string{
			HeaderTinfoilMaxOutputTokens,
			HeaderTinfoilCompletionCount,
			HeaderTinfoilRequestUsageMetrics,
		} {
			if got := request.Header.Get(header); got != "" {
				t.Fatalf("%s must not carry %s = %q", route, header, got)
			}
		}
	}

	noModel := httptest.NewRequest(http.MethodPost, "/v1/models", nil)
	applyUpstreamHints(noModel, RouteModels, []byte(`{}`), 1024)
	if got := noModel.Header.Get(HeaderTinfoilModel); got != "" {
		t.Fatalf("empty body produced a model hint: %q", got)
	}
	unsafe := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	applyUpstreamHints(unsafe, RouteChat, []byte(`{"model":"bad\u0001model"}`), 1024)
	if got := unsafe.Header.Get(HeaderTinfoilModel); got != "" {
		t.Fatalf("unsafe model produced a hint: %q", got)
	}
}
