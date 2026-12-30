//go:build nitro

package core

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tinfoilsh/tinfoil-go/verify"
)

type capturedRouterRequest struct {
	method  string
	url     string
	path    string
	headers http.Header
	body    []byte
}

type fakeRouterClient struct {
	mu          sync.Mutex
	baseURL     string
	ensureCalls int
	ensureFn    func(context.Context) error
	doCalls     int
	doFn        func(*http.Request) (*http.Response, error)
	requests    []capturedRouterRequest
}

func (f *fakeRouterClient) BaseURL() string { return f.baseURL }

func (f *fakeRouterClient) EnsureVerified(ctx context.Context) (*verify.VerificationReport, error) {
	f.mu.Lock()
	f.ensureCalls++
	fn := f.ensureFn
	f.mu.Unlock()
	if fn != nil {
		if err := fn(ctx); err != nil {
			return nil, err
		}
	}
	return &verify.VerificationReport{}, nil
}

func (f *fakeRouterClient) Do(request *http.Request) (*http.Response, error) {
	var body []byte
	if request.Body != nil {
		var err error
		body, err = io.ReadAll(request.Body)
		if err != nil {
			return nil, err
		}
	}
	f.mu.Lock()
	f.doCalls++
	f.requests = append(f.requests, capturedRouterRequest{
		method:  request.Method,
		url:     request.URL.String(),
		path:    request.URL.Path,
		headers: request.Header.Clone(),
		body:    body,
	})
	fn := f.doFn
	f.mu.Unlock()
	if fn != nil {
		return fn(request)
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader("ok")),
		Request:    request,
	}, nil
}

func (f *fakeRouterClient) setEnsure(fn func(context.Context) error) {
	f.mu.Lock()
	f.ensureFn = fn
	f.mu.Unlock()
}

func (f *fakeRouterClient) setDo(fn func(*http.Request) (*http.Response, error)) {
	f.mu.Lock()
	f.doFn = fn
	f.mu.Unlock()
}

func (f *fakeRouterClient) counts() (ensure int, calls int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ensureCalls, f.doCalls
}

func (f *fakeRouterClient) lastRequest() capturedRouterRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) == 0 {
		return capturedRouterRequest{}
	}
	return f.requests[len(f.requests)-1]
}

func newFakeTinfoilUpstream(apiKey string, client routerClient) *TinfoilUpstream {
	return &TinfoilUpstream{
		apiKey:          apiKey,
		maxOutputTokens: 321,
		newClient: func(context.Context) (routerClient, error) {
			return client, nil
		},
	}
}

func TestTinfoilUpstreamFirstSendDiscoversThenVerifiesEachSend(t *testing.T) {
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	var factories atomic.Int32
	upstream := &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			return client, nil
		},
	}
	body := []byte(`{"model":"confide-core-v1","messages":[]}`)
	for index := 1; index <= 2; index++ {
		response, err := upstream.Send(context.Background(), RouteChat, body)
		if err != nil {
			t.Fatalf("send %d: %v", index, err)
		}
		_ = response.Body.Close()
		if got := factories.Load(); got != 1 {
			t.Fatalf("after send %d, factory calls = %d, want 1", index, got)
		}
		ensure, calls := client.counts()
		if ensure != index || calls != index {
			t.Fatalf("after send %d, EnsureVerified = %d, Do = %d; want %d and %d", index, ensure, calls, index, index)
		}
	}
}

func TestTinfoilUpstreamRejectedFirstVerificationIsNotCached(t *testing.T) {
	rejected := errors.New("verification check rejected router")
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	client.setEnsure(func(context.Context) error { return rejected })
	var factories atomic.Int32
	upstream := &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			return client, nil
		},
	}
	body := []byte(`{"model":"m","messages":[]}`)
	if _, err := upstream.Send(context.Background(), RouteChat, body); !errors.Is(err, ErrUnavailable) || !errors.Is(err, rejected) {
		t.Fatalf("send error = %v, want ErrUnavailable wrapping rejection", err)
	}
	ensure, calls := client.counts()
	if factories.Load() != 1 || ensure != 1 || calls != 0 {
		t.Fatalf("rejected first verification: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
	}
	client.setEnsure(nil)
	response, err := upstream.Send(context.Background(), RouteChat, body)
	if err != nil {
		t.Fatalf("send after rejection: %v", err)
	}
	_ = response.Body.Close()
	if factories.Load() != 2 {
		t.Fatalf("after a rejected verification the next send must rediscover: factories = %d", factories.Load())
	}
	ensure, calls = client.counts()
	if ensure != 2 || calls != 1 {
		t.Fatalf("after rediscovery: ensure=%d do=%d", ensure, calls)
	}
}

func TestTinfoilUpstreamCachedEnsureVerifiedFailureInvalidates(t *testing.T) {
	rejected := errors.New("re-verification rejected")
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	var factories atomic.Int32
	upstream := &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			return client, nil
		},
	}
	body := []byte(`{"model":"m","messages":[]}`)
	first, err := upstream.Send(context.Background(), RouteChat, body)
	if err != nil {
		t.Fatalf("first send: %v", err)
	}
	_ = first.Body.Close()
	client.setEnsure(func(context.Context) error { return rejected })
	if _, err := upstream.Send(context.Background(), RouteChat, body); !errors.Is(err, ErrUnavailable) || !errors.Is(err, rejected) {
		t.Fatalf("send error = %v, want ErrUnavailable wrapping rejection", err)
	}
	ensure, calls := client.counts()
	if factories.Load() != 1 || ensure != 2 || calls != 1 {
		t.Fatalf("after cached EnsureVerified failure: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
	}
	client.setEnsure(nil)
	second, err := upstream.Send(context.Background(), RouteChat, body)
	if err != nil {
		t.Fatalf("send after invalidation: %v", err)
	}
	_ = second.Body.Close()
	ensure, calls = client.counts()
	if factories.Load() != 2 || ensure != 3 || calls != 2 {
		t.Fatalf("after rediscovery: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
	}
}

func TestTinfoilUpstreamDoFailureInvalidatesAndRediscovers(t *testing.T) {
	transportErr := errors.New("mock transport failed")
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	client.setDo(func(*http.Request) (*http.Response, error) { return nil, transportErr })
	var factories atomic.Int32
	apiKey := "test-api-key-not-secret"
	upstream := &TinfoilUpstream{
		apiKey:          apiKey,
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			return client, nil
		},
	}
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"body-canary"}]}`)
	_, err := upstream.Send(context.Background(), RouteChat, body)
	if !errors.Is(err, ErrUnavailable) || !errors.Is(err, transportErr) {
		t.Fatalf("send error = %v, want ErrUnavailable wrapping transport error", err)
	}
	if strings.Contains(err.Error(), apiKey) || strings.Contains(err.Error(), "body-canary") {
		t.Fatalf("send error leaked sensitive input: %v", err)
	}
	ensure, calls := client.counts()
	if factories.Load() != 1 || ensure != 1 || calls != 1 {
		t.Fatalf("after Do failure: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
	}
	client.setDo(nil)
	response, err := upstream.Send(context.Background(), RouteChat, body)
	if err != nil {
		t.Fatalf("send after Do failure: %v", err)
	}
	_ = response.Body.Close()
	ensure, calls = client.counts()
	if factories.Load() != 2 || ensure != 2 || calls != 2 {
		t.Fatalf("after rediscovery: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
	}
}

type trackingBody struct {
	reader *strings.Reader
	reads  int
	closes int
}

func (b *trackingBody) Read(p []byte) (int, error) {
	b.reads++
	return b.reader.Read(p)
}

func (b *trackingBody) Close() error {
	b.closes++
	return nil
}

func TestTinfoilUpstreamReturnsUpstreamResponseUntouched(t *testing.T) {
	for _, status := range []int{http.StatusTooManyRequests, http.StatusInternalServerError} {
		responseBody := `{"error":{"code":"rate_limit","message":"slow down"}}`
		body := &trackingBody{reader: strings.NewReader(responseBody)}
		client := &fakeRouterClient{baseURL: "https://router.example/"}
		wantResponse := &http.Response{
			StatusCode: status,
			Header: http.Header{
				"Content-Type":            []string{"application/json"},
				"Retry-After":             []string{"12"},
				"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=4,completion_tokens=0"},
			},
			Body: body,
		}
		client.setDo(func(*http.Request) (*http.Response, error) { return wantResponse, nil })
		upstream := newFakeTinfoilUpstream("test-api-key-not-secret", client)
		response, err := upstream.Send(context.Background(), RouteChat, []byte(`{"model":"m","messages":[]}`))
		if err != nil {
			t.Fatalf("status %d send: %v", status, err)
		}
		if response != wantResponse {
			t.Fatalf("status %d: the upstream response pointer changed", status)
		}
		if response.StatusCode != status || response.Header.Get("Retry-After") != "12" ||
			response.Header.Get("X-Tinfoil-Usage-Metrics") != "prompt_tokens=4,completion_tokens=0" {
			t.Fatalf("status %d: response was altered: %+v", status, response)
		}
		if body.reads != 0 || body.closes != 0 {
			t.Fatalf("status %d: adapter drained or closed the upstream body: reads=%d closes=%d", status, body.reads, body.closes)
		}
		read, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatalf("status %d read: %v", status, err)
		}
		if string(read) != responseBody {
			t.Fatalf("status %d body = %q", status, read)
		}
		if body.closes != 0 {
			t.Fatalf("status %d: adapter closed the body: closes=%d", status, body.closes)
		}
	}
}

func TestTinfoilUpstreamRoutesBodiesHeadersAndHints(t *testing.T) {
	apiKey := "test-api-key-not-secret"
	cases := []struct {
		name      string
		route     Route
		path      string
		body      string
		model     string
		chatHints bool
	}{
		{
			name:      "chat",
			route:     RouteChat,
			path:      "/v1/chat/completions",
			body:      `{"model":"gpt-oss-120b","stream":true, "messages":[{"role":"user","content":"hello"}]}`,
			model:     "gpt-oss-120b",
			chatHints: true,
		},
		{
			name:      "models",
			route:     RouteModels,
			path:      "/v1/models",
			body:      `{"limit":10}`,
			model:     "",
			chatHints: false,
		},
		{
			name:      "speech",
			route:     RouteSpeech,
			path:      "/v1/audio/speech",
			body:      `{"model":"voxtral-tts","input":"hi","response_format":"wav"}`,
			model:     "voxtral-tts",
			chatHints: false,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			client := &fakeRouterClient{baseURL: "https://router.example/"}
			upstream := newFakeTinfoilUpstream(apiKey, client)
			response, err := upstream.Send(context.Background(), testCase.route, []byte(testCase.body))
			if err != nil {
				t.Fatalf("send: %v", err)
			}
			_ = response.Body.Close()
			request := client.lastRequest()
			if request.method != http.MethodPost {
				t.Fatalf("method = %q", request.method)
			}
			if request.path != testCase.path || request.url != "https://router.example"+testCase.path {
				t.Fatalf("url = %q path = %q, want %q", request.url, request.path, testCase.path)
			}
			if !bytes.Equal(request.body, []byte(testCase.body)) {
				t.Fatalf("body = %q, want exact %q", request.body, testCase.body)
			}
			if got := request.headers.Get("Content-Type"); got != "application/json" {
				t.Fatalf("Content-Type = %q", got)
			}
			if got := request.headers.Get("Authorization"); got != "Bearer "+apiKey {
				t.Fatalf("Authorization = %q", got)
			}
			if got := request.headers.Get("Accept-Encoding"); got != "identity" {
				t.Fatalf("Accept-Encoding = %q", got)
			}
			modelValues, hasModel := request.headers[HeaderTinfoilModel]
			if testCase.model == "" {
				if hasModel {
					t.Fatalf("unexpected model hint: %v", modelValues)
				}
			} else if !hasModel || len(modelValues) != 1 || modelValues[0] != testCase.model {
				t.Fatalf("model hint = %v, want %q", modelValues, testCase.model)
			}
			if testCase.chatHints {
				if got := request.headers.Get(HeaderTinfoilMaxOutputTokens); got != "321" {
					t.Fatalf("%s = %q", HeaderTinfoilMaxOutputTokens, got)
				}
				if got := request.headers.Get(HeaderTinfoilCompletionCount); got != "1" {
					t.Fatalf("%s = %q", HeaderTinfoilCompletionCount, got)
				}
				if got := request.headers.Get(HeaderTinfoilRequestUsageMetrics); got != "true" {
					t.Fatalf("%s = %q", HeaderTinfoilRequestUsageMetrics, got)
				}
			} else {
				for _, header := range []string{
					HeaderTinfoilMaxOutputTokens,
					HeaderTinfoilCompletionCount,
					HeaderTinfoilRequestUsageMetrics,
				} {
					if values, present := request.headers[header]; present {
						t.Fatalf("non-chat route received %s: %v", header, values)
					}
				}
			}
		})
	}
}

func TestTinfoilUpstreamRejectsInvalidRouteAndBaseWithoutDo(t *testing.T) {
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	upstream := newFakeTinfoilUpstream("test-api-key-not-secret", client)
	if _, err := upstream.Send(context.Background(), Route("unknown"), []byte(`{}`)); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("unknown route error = %v", err)
	}
	ensure, calls := client.counts()
	if ensure != 0 || calls != 0 {
		t.Fatalf("unknown route reached the router: ensure=%d do=%d", ensure, calls)
	}

	emptyBase := &fakeRouterClient{baseURL: ""}
	upstream = newFakeTinfoilUpstream("test-api-key-not-secret", emptyBase)
	if _, err := upstream.Send(context.Background(), RouteChat, []byte(`{}`)); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("empty base error = %v", err)
	}
	_, calls = emptyBase.counts()
	if calls != 0 {
		t.Fatalf("empty base reached Do %d times", calls)
	}
}

func TestTinfoilUpstreamContextCancellationIsBounded(t *testing.T) {
	body := []byte(`{"model":"m","messages":[]}`)

	t.Run("first verification", func(t *testing.T) {
		client := &fakeRouterClient{baseURL: "https://router.example/"}
		var factories atomic.Int32
		upstream := &TinfoilUpstream{
			apiKey:          "test-api-key-not-secret",
			maxOutputTokens: 128,
			newClient: func(ctx context.Context) (routerClient, error) {
				factories.Add(1)
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				return client, nil
			},
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		started := time.Now()
		_, err := upstream.Send(ctx, RouteChat, body)
		if !errors.Is(err, ErrUnavailable) || !errors.Is(err, context.Canceled) {
			t.Fatalf("send error = %v, want ErrUnavailable wrapping context.Canceled", err)
		}
		if time.Since(started) > time.Second {
			t.Fatalf("canceled send took %v", time.Since(started))
		}
		ensure, calls := client.counts()
		if factories.Load() != 1 || ensure != 0 || calls != 0 {
			t.Fatalf("canceled send: factories=%d ensure=%d do=%d", factories.Load(), ensure, calls)
		}
		response, err := upstream.Send(context.Background(), RouteChat, body)
		if err != nil {
			t.Fatalf("send after canceled discovery: %v", err)
		}
		_ = response.Body.Close()
		if factories.Load() != 2 {
			t.Fatalf("factory calls after recovery = %d, want 2", factories.Load())
		}
	})

	t.Run("cached ensure verified", func(t *testing.T) {
		client := &fakeRouterClient{baseURL: "https://router.example/"}
		var factories atomic.Int32
		upstream := &TinfoilUpstream{
			apiKey:          "test-api-key-not-secret",
			maxOutputTokens: 128,
			newClient: func(context.Context) (routerClient, error) {
				factories.Add(1)
				return client, nil
			},
		}
		first, err := upstream.Send(context.Background(), RouteChat, body)
		if err != nil {
			t.Fatalf("first send: %v", err)
		}
		_ = first.Body.Close()
		client.setEnsure(func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		})
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		started := time.Now()
		_, err = upstream.Send(ctx, RouteChat, body)
		if !errors.Is(err, ErrUnavailable) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("send error = %v, want ErrUnavailable wrapping deadline", err)
		}
		if time.Since(started) > time.Second {
			t.Fatalf("timed out send took %v", time.Since(started))
		}
		client.setEnsure(nil)
		second, err := upstream.Send(context.Background(), RouteChat, body)
		if err != nil {
			t.Fatalf("send after timeout: %v", err)
		}
		_ = second.Body.Close()
		if factories.Load() != 2 {
			t.Fatalf("factory calls after timeout = %d, want 2", factories.Load())
		}
	})

	t.Run("do", func(t *testing.T) {
		client := &fakeRouterClient{baseURL: "https://router.example/"}
		var factories atomic.Int32
		client.setDo(func(request *http.Request) (*http.Response, error) {
			<-request.Context().Done()
			return nil, request.Context().Err()
		})
		upstream := &TinfoilUpstream{
			apiKey:          "test-api-key-not-secret",
			maxOutputTokens: 128,
			newClient: func(context.Context) (routerClient, error) {
				factories.Add(1)
				return client, nil
			},
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		started := time.Now()
		_, err := upstream.Send(ctx, RouteChat, body)
		if !errors.Is(err, ErrUnavailable) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("send error = %v, want ErrUnavailable wrapping deadline", err)
		}
		if time.Since(started) > time.Second {
			t.Fatalf("timed out Do took %v", time.Since(started))
		}
		client.setDo(nil)
		response, err := upstream.Send(context.Background(), RouteChat, body)
		if err != nil {
			t.Fatalf("send after timeout: %v", err)
		}
		_ = response.Body.Close()
		if factories.Load() != 2 {
			t.Fatalf("factory calls after timeout = %d, want 2", factories.Load())
		}
	})
}

func TestTinfoilUpstreamConcurrentFirstVerification(t *testing.T) {
	const callers = 8
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	entered := make(chan struct{})
	release := make(chan struct{})
	var enterOnce sync.Once
	var releaseOnce sync.Once
	releaseAll := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseAll()
	var factories atomic.Int32
	upstream := &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			enterOnce.Do(func() { close(entered) })
			<-release
			return client, nil
		},
	}
	body := []byte(`{"model":"m","messages":[]}`)
	errs := make(chan error, callers)
	var ready sync.WaitGroup
	ready.Add(callers)
	for index := 0; index < callers; index++ {
		go func() {
			ready.Done()
			response, err := upstream.Send(context.Background(), RouteChat, body)
			if err == nil {
				_ = response.Body.Close()
			}
			errs <- err
		}()
	}
	ready.Wait()
	<-entered
	time.Sleep(30 * time.Millisecond)
	releaseAll()
	for index := 0; index < callers; index++ {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent send %d: %v", index, err)
		}
	}
	ensure, calls := client.counts()
	if factories.Load() != 1 {
		t.Fatalf("factory calls = %d, want 1 for concurrent first verification", factories.Load())
	}
	if calls != callers {
		t.Fatalf("Do calls = %d, want %d", calls, callers)
	}
	if ensure < 1 || ensure > callers {
		t.Fatalf("EnsureVerified calls = %d, want between 1 and %d", ensure, callers)
	}
}

func TestTinfoilUpstreamConcurrentVerificationFailureIsNotCached(t *testing.T) {
	const callers = 8
	rejected := errors.New("verification check rejected router")
	client := &fakeRouterClient{baseURL: "https://router.example/"}
	client.setEnsure(func(context.Context) error { return rejected })
	entered := make(chan struct{})
	release := make(chan struct{})
	var enterOnce sync.Once
	var releaseOnce sync.Once
	releaseAll := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseAll()
	var factories atomic.Int32
	upstream := &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(context.Context) (routerClient, error) {
			factories.Add(1)
			enterOnce.Do(func() { close(entered) })
			<-release
			return client, nil
		},
	}
	body := []byte(`{"model":"m","messages":[]}`)
	errs := make(chan error, callers)
	var ready sync.WaitGroup
	ready.Add(callers)
	for index := 0; index < callers; index++ {
		go func() {
			ready.Done()
			_, err := upstream.Send(context.Background(), RouteChat, body)
			errs <- err
		}()
	}
	ready.Wait()
	<-entered
	time.Sleep(30 * time.Millisecond)
	releaseAll()
	for index := 0; index < callers; index++ {
		err := <-errs
		if !errors.Is(err, ErrUnavailable) || !errors.Is(err, rejected) {
			t.Fatalf("concurrent send %d error = %v", index, err)
		}
	}
	if factories.Load() != 1 {
		t.Fatalf("factory calls = %d, want 1", factories.Load())
	}
	_, calls := client.counts()
	if calls != 0 {
		t.Fatalf("a rejected router received %d requests", calls)
	}
	client.setEnsure(nil)
	response, err := upstream.Send(context.Background(), RouteChat, body)
	if err != nil {
		t.Fatalf("send after rejected wave: %v", err)
	}
	_ = response.Body.Close()
	if factories.Load() != 2 {
		t.Fatalf("after rejected wave factory calls = %d, want 2", factories.Load())
	}
}
