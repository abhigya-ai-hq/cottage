//go:build nitro

package core

import (
	"bytes"
	"context"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hpke"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type nitroHTTPTestAttestor struct{}

func (nitroHTTPTestAttestor) Mode() string { return "nitro" }

func (nitroHTTPTestAttestor) Document([]byte, []byte, []byte, time.Time) ([]byte, int64, error) {
	return nil, 0, errors.New("attestation document not used in this test")
}

type lockedLogBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedLogBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

func newSealedTinfoilHTTPServer(t *testing.T, upstream Upstream, logger *slog.Logger) (*httptest.Server, *Server, ed25519.PrivateKey) {
	t.Helper()
	entitlementPublic, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	sessionID := make([]byte, SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             nitroHTTPTestAttestor{},
		Upstream:             upstream,
		EntitlementPublicKey: entitlementPublic,
		Logger:               logger,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)
	return httpServer, server, issuer
}

type nitroTestSender struct {
	sessionID []byte
	enc       []byte
	c2s       cipher.AEAD
	s2c       cipher.AEAD
}

func newNitroTestSender(t *testing.T, sessionID, sessionPublicKey []byte) *nitroTestSender {
	t.Helper()
	publicKey, err := hpkeKEM.NewPublicKey(sessionPublicKey)
	if err != nil {
		t.Fatalf("session public key: %v", err)
	}
	enc, context, err := hpke.NewSender(publicKey, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(HPKEInfo))
	if err != nil {
		t.Fatalf("hpke sender: %v", err)
	}
	secret, err := context.Export(ExportLabel, AEADKeyLen)
	if err != nil {
		t.Fatalf("hpke export: %v", err)
	}
	c2sKey, err := hkdfSHA256(secret, sessionID, []byte(C2SInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("c2s key: %v", err)
	}
	s2cKey, err := hkdfSHA256(secret, sessionID, []byte(S2CInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("s2c key: %v", err)
	}
	c2s, err := newGCM(c2sKey)
	if err != nil {
		t.Fatalf("c2s cipher: %v", err)
	}
	s2c, err := newGCM(s2cKey)
	if err != nil {
		t.Fatalf("s2c cipher: %v", err)
	}
	return &nitroTestSender{
		sessionID: append([]byte(nil), sessionID...),
		enc:       enc,
		c2s:       c2s,
		s2c:       s2c,
	}
}

func (s *nitroTestSender) sealRequest(t *testing.T, route Route, token string, body []byte) []byte {
	t.Helper()
	requestID, err := newUUID()
	if err != nil {
		t.Fatalf("request id: %v", err)
	}
	envelope, err := buildEnvelope(route, requestID, time.Now().Unix(), token, body)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed := s.c2s.Seal(nil, gcmNonce(0), envelope, requestAAD(s.sessionID))
	return sealed
}

func (s *nitroTestSender) openFrames(t *testing.T, raw []byte) [][]byte {
	t.Helper()
	var frames [][]byte
	offset := 0
	sequence := uint64(0)
	for offset < len(raw) {
		if len(raw)-offset < 4 {
			t.Fatalf("truncated frame header at %d", offset)
		}
		length := int(binary.BigEndian.Uint32(raw[offset : offset+4]))
		offset += 4
		if length <= FrameNonceLen+AEADTagLen || length > MaxFrameBody || offset+length > len(raw) {
			t.Fatalf("malformed frame length %d at %d (total %d)", length, offset-4, len(raw))
		}
		body := raw[offset : offset+length]
		nonce := body[:FrameNonceLen]
		plaintext, err := s.s2c.Open(nil, nonce, body[FrameNonceLen:], responseAAD(s.sessionID, sequence))
		if err != nil {
			t.Fatalf("open frame %d: %v", sequence, err)
		}
		frames = append(frames, plaintext)
		offset += length
		sequence++
	}
	if len(frames) == 0 {
		t.Fatal("response had no sealed frames")
	}
	return frames
}

func doSealedTestRequest(t *testing.T, httpServer *httptest.Server, server *Server, issuer ed25519.PrivateKey, route Route, payload []byte) ([][]byte, string) {
	t.Helper()
	token, err := IssueEntitlement(issuer, "test-subject", time.Now().Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	sender := newNitroTestSender(t, server.sessionID, server.SessionPublicKey())
	sealed := sender.sealRequest(t, route, token, payload)
	request, err := http.NewRequest(http.MethodPost, httpServer.URL+route.Path(), bytes.NewReader(sealed))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", ContentTypeEnvelope)
	request.Header.Set(HeaderSession, encodeBase64URL(sender.sessionID))
	request.Header.Set(HeaderEnc, encodeBase64URL(sender.enc))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("sealed HTTP status = %d", response.StatusCode)
	}
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read frames: %v", err)
	}
	return sender.openFrames(t, raw), token
}

func TestTinfoilUpstreamHTTPFailureIsSealedUnavailable(t *testing.T) {
	apiKey := "test-api-key-not-secret"
	payload := []byte(`{"model":"m","messages":[{"role":"user","content":"body-canary-secret"}]}`)
	cases := []struct {
		name       string
		configure  func(*fakeRouterClient)
		wantDoCall int
	}{
		{
			name: "verification failure",
			configure: func(client *fakeRouterClient) {
				client.setEnsure(func(context.Context) error { return errors.New("attestation rejected") })
			},
			wantDoCall: 0,
		},
		{
			name: "transport failure",
			configure: func(client *fakeRouterClient) {
				client.setDo(func(*http.Request) (*http.Response, error) { return nil, errors.New("router transport failed") })
			},
			wantDoCall: 1,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			client := &fakeRouterClient{baseURL: "https://router.example/"}
			testCase.configure(client)
			upstream := &TinfoilUpstream{
				apiKey:          apiKey,
				maxOutputTokens: 128,
				newClient: func(context.Context) (routerClient, error) {
					return client, nil
				},
			}
			logs := &lockedLogBuffer{}
			logger := slog.New(slog.NewTextHandler(logs, nil))
			httpServer, server, issuer := newSealedTinfoilHTTPServer(t, upstream, logger)
			frames, token := doSealedTestRequest(t, httpServer, server, issuer, RouteChat, payload)
			if len(frames) != 1 {
				t.Fatalf("sealed error frames = %d, want 1", len(frames))
			}
			var failure struct {
				Version int             `json:"version"`
				Error   sealedErrorBody `json:"error"`
			}
			if err := json.Unmarshal(frames[0], &failure); err != nil {
				t.Fatalf("sealed error decode: %v", err)
			}
			if failure.Version != Version || failure.Error.Code != "upstream_unavailable" || failure.Error.Status != http.StatusBadGateway {
				t.Fatalf("sealed error = %+v", failure)
			}
			_, calls := client.counts()
			if calls != testCase.wantDoCall {
				t.Fatalf("Do calls = %d, want %d", calls, testCase.wantDoCall)
			}
			logged := logs.String()
			if !strings.Contains(logged, "upstream_failed") || !strings.Contains(logged, "class=unavailable") {
				t.Fatalf("expected upstream failure log, got %q", logged)
			}
			for _, secret := range []string{apiKey, token, "body-canary-secret"} {
				if strings.Contains(logged, secret) {
					t.Fatalf("log leaked %q: %s", secret, logged)
				}
			}
		})
	}
}

func TestTinfoilUpstreamHTTPPreservesUpstreamErrorFraming(t *testing.T) {
	apiKey := "test-api-key-not-secret"
	payload := []byte(`{"model":"m","messages":[{"role":"user","content":"body-canary-secret"}]}`)
	for _, status := range []int{http.StatusTooManyRequests, http.StatusInternalServerError} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			upstreamBody := `{"error":{"message":"rate-limit-body-canary"}}`
			client := &fakeRouterClient{baseURL: "https://router.example/"}
			client.setDo(func(*http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: status,
					Header: http.Header{
						"Content-Type":            []string{"application/json"},
						"Retry-After":             []string{"9"},
						"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=4,completion_tokens=0"},
					},
					Body: io.NopCloser(strings.NewReader(upstreamBody)),
				}, nil
			})
			upstream := &TinfoilUpstream{
				apiKey:          apiKey,
				maxOutputTokens: 128,
				newClient: func(context.Context) (routerClient, error) {
					return client, nil
				},
			}
			logs := &lockedLogBuffer{}
			logger := slog.New(slog.NewTextHandler(logs, nil))
			httpServer, server, issuer := newSealedTinfoilHTTPServer(t, upstream, logger)
			frames, token := doSealedTestRequest(t, httpServer, server, issuer, RouteChat, payload)
			if len(frames) != 2 {
				t.Fatalf("frames = %d, want head and body", len(frames))
			}
			head, err := parseResponseHead(frames[0])
			if err != nil {
				t.Fatalf("response head: %v", err)
			}
			if head.Status != status {
				t.Fatalf("head status = %d, want %d", head.Status, status)
			}
			if head.Headers["content-type"] != "application/json" || head.Headers["retry-after"] != "9" ||
				head.Headers["x-tinfoil-usage-metrics"] != "prompt_tokens=4,completion_tokens=0" {
				t.Fatalf("head headers = %v", head.Headers)
			}
			if string(frames[1]) != upstreamBody {
				t.Fatalf("body = %q, want %q", frames[1], upstreamBody)
			}
			logged := logs.String()
			if !strings.Contains(logged, "status="+strconv.Itoa(status)) || !strings.Contains(logged, "outcome=ok") {
				t.Fatalf("expected status log, got %q", logged)
			}
			for _, secret := range []string{apiKey, token, "body-canary-secret", "rate-limit-body-canary"} {
				if strings.Contains(logged, secret) {
					t.Fatalf("log leaked %q: %s", secret, logged)
				}
			}
		})
	}
}
