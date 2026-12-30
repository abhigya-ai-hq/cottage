package mocks

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestUpstreamStreamsInOrder(t *testing.T) {
	upstream := NewUpstream("data: one", "data: two", "data: [DONE]")
	server := httptest.NewServer(upstream.Handler())
	defer server.Close()

	body := `{"model":"m","stream":true}`
	response, err := http.Post(server.URL+"/v1/chat/completions", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	streamed, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if want := "data: one\n\ndata: two\n\ndata: [DONE]\n\n"; want != string(streamed) {
		t.Fatalf("stream = %q, want %q", streamed, want)
	}
	if upstream.Requests() != 1 {
		t.Fatalf("requests = %d", upstream.Requests())
	}
	if string(upstream.LastBody()) != body {
		t.Fatalf("body = %q", upstream.LastBody())
	}

	stats, err := http.Get(server.URL + "/stats")
	if err != nil {
		t.Fatalf("stats: %v", err)
	}
	defer stats.Body.Close()
	payload, _ := io.ReadAll(stats.Body)
	if !strings.Contains(string(payload), `"requests":1`) {
		t.Fatalf("stats = %s", payload)
	}

	recorded, err := http.Get(server.URL + "/stats/body")
	if err != nil {
		t.Fatalf("stats body: %v", err)
	}
	defer recorded.Body.Close()
	exact, _ := io.ReadAll(recorded.Body)
	if string(exact) != body {
		t.Fatalf("recorded body changed: %q", exact)
	}
}

func TestUpstreamFailureStatus(t *testing.T) {
	upstream := NewUpstream()
	upstream.SetStatus(http.StatusTooManyRequests)
	server := httptest.NewServer(upstream.Handler())
	defer server.Close()

	response, err := http.Post(server.URL+"/v1/chat/completions", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d", response.StatusCode)
	}
	payload, _ := io.ReadAll(response.Body)
	if !strings.Contains(string(payload), "error") {
		t.Fatalf("body = %s", payload)
	}
}

func TestResetClearsCounters(t *testing.T) {
	upstream := NewUpstream()
	server := httptest.NewServer(upstream.Handler())
	defer server.Close()

	if _, err := http.Post(server.URL+"/v1/chat/completions", "application/json", strings.NewReader(`{}`)); err != nil {
		t.Fatalf("post: %v", err)
	}
	if upstream.Requests() != 1 {
		t.Fatalf("requests = %d", upstream.Requests())
	}
	upstream.Reset()
	if upstream.Requests() != 0 || upstream.LastBody() != nil {
		t.Fatal("reset did not clear the counters")
	}
}

func TestKeyPairRoundTrips(t *testing.T) {
	keys, err := NewKeyPair()
	if err != nil {
		t.Fatalf("keys: %v", err)
	}
	again, err := KeyPairFromBase64(keys.SeedBase64URL())
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if again.PublicBase64URL() != keys.PublicBase64URL() {
		t.Fatal("the seed does not derive the same public key")
	}
	if _, err := KeyPairFromBase64("short"); err == nil {
		t.Fatal("a short seed must be rejected")
	}
}

func TestIssuerProducesVerifiableTokens(t *testing.T) {
	keys, err := NewKeyPair()
	if err != nil {
		t.Fatalf("keys: %v", err)
	}
	issuer, err := NewIssuerFor(keys)
	if err != nil {
		t.Fatalf("issuer: %v", err)
	}
	token, err := issuer.Issue("user-test-1", 4102444800, "chat")
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if strings.Count(token, ".") != 1 {
		t.Fatalf("token shape = %q", token)
	}
	if _, err := NewIssuerFor(nil); err == nil {
		t.Fatal("an issuer without a key must be rejected")
	}
}

func TestUpstreamServesActiveRoutes(t *testing.T) {
	upstream := NewUpstream()
	server := httptest.NewServer(upstream.Handler())
	defer server.Close()

	modelsResponse, err := http.Post(server.URL+"/v1/models", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("models: %v", err)
	}
	defer modelsResponse.Body.Close()
	if modelsResponse.StatusCode != http.StatusOK || modelsResponse.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("models status/type = %d %q", modelsResponse.StatusCode, modelsResponse.Header.Get("Content-Type"))
	}
	var catalog struct {
		Object string `json:"object"`
		Data   []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(modelsResponse.Body).Decode(&catalog); err != nil {
		t.Fatalf("decode catalog: %v", err)
	}
	if catalog.Object != "list" || len(catalog.Data) < 3 {
		t.Fatalf("catalog = %+v", catalog)
	}
	ids := map[string]bool{}
	for _, model := range catalog.Data {
		ids[model.ID] = true
	}
	for _, want := range []string{"confide-core-v1", "voxtral-tts", "gpt-oss-120b"} {
		if !ids[want] {
			t.Fatalf("catalog missing %q: %+v", want, ids)
		}
	}

	speechResponse, err := http.Post(server.URL+"/v1/audio/speech", "application/json", strings.NewReader(`{"model":"voxtral-tts","input":"hi"}`))
	if err != nil {
		t.Fatalf("speech: %v", err)
	}
	defer speechResponse.Body.Close()
	if speechResponse.Header.Get("Content-Type") != "audio/wav" {
		t.Fatalf("speech content-type = %q", speechResponse.Header.Get("Content-Type"))
	}
	wav, _ := io.ReadAll(speechResponse.Body)
	if len(wav) <= 44 || string(wav[:4]) != "RIFF" || string(wav[8:12]) != "WAVE" || bytes.IndexByte(wav, 0) < 0 {
		t.Fatalf("speech body is not binary wav: len=%d", len(wav))
	}

	nonStream, err := http.Post(server.URL+"/v1/chat/completions", "application/json", strings.NewReader(`{"model":"m","stream":false}`))
	if err != nil {
		t.Fatalf("chat: %v", err)
	}
	defer nonStream.Body.Close()
	if nonStream.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("non-stream content-type = %q", nonStream.Header.Get("Content-Type"))
	}
	var completion struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(nonStream.Body).Decode(&completion); err != nil {
		t.Fatalf("decode chat: %v", err)
	}
	if len(completion.Choices) != 1 || completion.Choices[0].Message.Content != "hello" {
		t.Fatalf("completion = %+v", completion)
	}

	if upstream.Requests() != 3 || upstream.RequestsOn("/v1/models") != 1 || upstream.RequestsOn("/v1/audio/speech") != 1 || upstream.RequestsOn("/v1/chat/completions") != 1 {
		t.Fatalf("route counts: total=%d", upstream.Requests())
	}
	if got := string(upstream.LastBodyOn("/v1/audio/speech")); got != `{"model":"voxtral-tts","input":"hi"}` {
		t.Fatalf("speech recorded body = %q", got)
	}
}

func TestUpstreamConfigAndHeaderCapture(t *testing.T) {
	upstream := NewUpstream()
	server := httptest.NewServer(upstream.Handler())
	defer server.Close()

	configured, err := http.Post(server.URL+"/config", "application/json", strings.NewReader(`{"status":429,"retry_after":"9","usage_metrics":"prompt_tokens=3"}`))
	if err != nil {
		t.Fatalf("config: %v", err)
	}
	configured.Body.Close()
	if configured.StatusCode != http.StatusNoContent {
		t.Fatalf("config status = %d", configured.StatusCode)
	}

	request, err := http.NewRequest(http.MethodPost, server.URL+"/v1/chat/completions", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("X-Tinfoil-Model", "confide-core-v1")
	request.Header.Set("X-Tinfoil-Max-Output-Tokens", "1024")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusTooManyRequests || response.Header.Get("Retry-After") != "9" || response.Header.Get("X-Tinfoil-Usage-Metrics") != "prompt_tokens=3" {
		t.Fatalf("custom response: status=%d retry=%q usage=%q", response.StatusCode, response.Header.Get("Retry-After"), response.Header.Get("X-Tinfoil-Usage-Metrics"))
	}
	headers := upstream.LastHeadersOn("/v1/chat/completions")
	if headers.Get("X-Tinfoil-Model") != "confide-core-v1" || headers.Get("X-Tinfoil-Max-Output-Tokens") != "1024" {
		t.Fatalf("captured headers = %v", headers)
	}

	headersResponse, err := http.Get(server.URL + "/stats/headers?path=" + url.QueryEscape("/v1/chat/completions"))
	if err != nil {
		t.Fatalf("stats headers: %v", err)
	}
	defer headersResponse.Body.Close()
	var remote http.Header
	if err := json.NewDecoder(headersResponse.Body).Decode(&remote); err != nil {
		t.Fatalf("decode headers: %v", err)
	}
	if remote.Get("X-Tinfoil-Model") != "confide-core-v1" {
		t.Fatalf("remote headers = %v", remote)
	}
	bodyResponse, err := http.Get(server.URL + "/stats/body?path=" + url.QueryEscape("/v1/chat/completions"))
	if err != nil {
		t.Fatalf("stats body: %v", err)
	}
	defer bodyResponse.Body.Close()
	body, _ := io.ReadAll(bodyResponse.Body)
	if string(body) != `{}` {
		t.Fatalf("stats body = %q", body)
	}

	upstream.Reset()
	if upstream.Requests() != 0 || upstream.LastBodyOn("/v1/chat/completions") != nil {
		t.Fatal("reset did not clear route records")
	}
	cleared, err := http.Post(server.URL+"/config", "application/json", strings.NewReader(`{"status":200,"retry_after":"","usage_metrics":""}`))
	if err != nil {
		t.Fatalf("clear config: %v", err)
	}
	cleared.Body.Close()
	okResponse, err := http.Post(server.URL+"/v1/models", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("models after reset: %v", err)
	}
	defer okResponse.Body.Close()
	if okResponse.StatusCode != http.StatusOK || okResponse.Header.Get("Retry-After") != "" {
		t.Fatalf("status after reset = %d", okResponse.StatusCode)
	}
}
