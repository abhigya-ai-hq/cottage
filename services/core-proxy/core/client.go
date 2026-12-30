//go:build !nitro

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
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// sender is the client half of one sealed session.
//
// It keeps the derived keys rather than the AEADs so that a caller can open a
// second response for the same sealed bytes, which is what a replay probe
// needs: the request is identical, only the response is new.
type sender struct {
	sessionID []byte
	enc       []byte
	c2sKey    []byte
	s2cKey    []byte
}

func newSender(sessionID, corePublicKey []byte) (*sender, error) {
	if len(sessionID) != SessionIDLen {
		return nil, errors.New("session id must be 16 bytes")
	}
	if len(corePublicKey) != KeyLen {
		return nil, errors.New("session public key must be 32 bytes")
	}
	publicKey, err := hpkeKEM.NewPublicKey(corePublicKey)
	if err != nil {
		return nil, err
	}
	enc, context, err := hpke.NewSender(publicKey, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(HPKEInfo))
	if err != nil {
		return nil, err
	}
	secret, err := context.Export(ExportLabel, AEADKeyLen)
	if err != nil {
		return nil, err
	}
	defer wipe(secret)
	c2sKey, err := hkdfSHA256(secret, sessionID, []byte(C2SInfo), AEADKeyLen)
	if err != nil {
		return nil, err
	}
	defer wipe(c2sKey)
	s2cKey, err := hkdfSHA256(secret, sessionID, []byte(S2CInfo), AEADKeyLen)
	if err != nil {
		return nil, err
	}
	defer wipe(s2cKey)
	return &sender{
		sessionID: append([]byte(nil), sessionID...),
		enc:       enc,
		c2sKey:    append([]byte(nil), c2sKey...),
		s2cKey:    append([]byte(nil), s2cKey...),
	}, nil
}

func (s *sender) sealRequest(plaintext []byte) ([]byte, error) {
	if len(plaintext) > MaxSealedRequest {
		return nil, errTooLarge
	}
	c2s, err := newGCM(s.c2sKey)
	if err != nil {
		return nil, err
	}
	return c2s.Seal(nil, gcmNonce(0), plaintext, requestAAD(s.sessionID)), nil
}

// opener returns a fresh reader for this session's response frames.
func (s *sender) opener() (*opener, error) {
	s2c, err := newGCM(s.s2cKey)
	if err != nil {
		return nil, err
	}
	return &opener{sessionID: s.sessionID, s2c: s2c}, nil
}

// opener decrypts response frames in order.
type opener struct {
	sessionID []byte
	s2c       cipher.AEAD
	next      uint64
}

// openFrame decrypts one frame body: the random 12-byte nonce followed by the
// ciphertext.
func (o *opener) openFrame(body []byte) ([]byte, error) {
	if len(body) < FrameNonceLen+AEADTagLen || len(body) > MaxFrameBody {
		return nil, errFrameMalformed
	}
	nonce := body[:FrameNonceLen]
	ciphertext := body[FrameNonceLen:]
	plaintext, err := o.s2c.Open(nil, nonce, ciphertext, responseAAD(o.sessionID, o.next))
	if err != nil {
		return nil, errSealedRejected
	}
	o.next++
	return plaintext, nil
}

// Attestation is a parsed `/attestation` response.
type Attestation struct {
	Version             int    `json:"version"`
	Mode                string `json:"mode"`
	SessionID           string `json:"session_id"`
	SessionPublicKey    string `json:"session_public_key"`
	AttestationDocument []byte `json:"attestation_document"`
	ExpiresAt           int64  `json:"expires_at"`
}

// Client is a reference implementation of the protocol's client half. The
// production client is the Rust local proxy; this one exists for tests, for
// operator smoke checks, and for the harness binaries.
type Client struct {
	// BaseURL is the core or gateway origin, without a trailing slash.
	BaseURL string
	// HTTP is the transport; nil uses a client with a 30 s timeout.
	HTTP *http.Client
	// Root is the dev attestation root.
	Root ed25519.PublicKey
	// Measurement is the measurement a dev document must carry.
	Measurement string
	// Now returns the current time; nil uses time.Now.
	Now func() time.Time
}

func (c *Client) httpClient() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (c *Client) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// FetchAttestation requests a fresh attestation for a fresh nonce.
func (c *Client) FetchAttestation(ctx context.Context) (Attestation, []byte, error) {
	nonce := make([]byte, NonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return Attestation{}, nil, err
	}
	url := c.BaseURL + "/attestation?nonce=" + encodeBase64URL(nonce)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return Attestation{}, nil, err
	}
	response, err := c.httpClient().Do(request)
	if err != nil {
		return Attestation{}, nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return Attestation{}, nil, fmt.Errorf("attestation status %d", response.StatusCode)
	}
	var wire wireAttestation
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&wire); err != nil {
		return Attestation{}, nil, fmt.Errorf("attestation body: %w", err)
	}
	document, err := decodeBase64Std(wire.AttestationDocument)
	if err != nil {
		return Attestation{}, nil, fmt.Errorf("attestation document: %w", err)
	}
	return Attestation{
		Version:             wire.Version,
		Mode:                wire.Mode,
		SessionID:           wire.SessionID,
		SessionPublicKey:    wire.SessionPublicKey,
		AttestationDocument: document,
		ExpiresAt:           wire.ExpiresAt,
	}, nonce, nil
}

// Sealed is one request envelope, sealed to a verified core.
type Sealed struct {
	// SessionHeader is the X-Confide-Session value.
	SessionHeader string
	// EncHeader is the X-Confide-Enc value.
	EncHeader string
	// Route is the workload route named in the envelope.
	Route Route
	// Body is the sealed envelope.
	Body   []byte
	sender *sender
}

// Seal verifies the core and seals one chat request.
//
// An empty requestID generates one; a zero issuedAt uses the client clock.
// Tests pass explicit values to replay or backdate a request.
func (c *Client) Seal(ctx context.Context, token string, payload []byte, requestID string, issuedAt int64) (*Sealed, error) {
	return c.SealRoute(ctx, RouteChat, token, payload, requestID, issuedAt)
}

// SealRoute verifies the core and seals one request for the selected route.
func (c *Client) SealRoute(ctx context.Context, route Route, token string, payload []byte, requestID string, issuedAt int64) (*Sealed, error) {
	if !route.valid() {
		return nil, errors.New("route is not supported")
	}
	attestation, nonce, err := c.FetchAttestation(ctx)
	if err != nil {
		return nil, err
	}
	if attestation.Version != Version {
		return nil, errUnknownProtocol
	}
	sessionID, err := decodeBase64URLExact(attestation.SessionID, SessionIDLen)
	if err != nil {
		return nil, fmt.Errorf("attestation session id: %w", err)
	}
	sessionPublicKey, err := decodeBase64URLExact(attestation.SessionPublicKey, KeyLen)
	if err != nil {
		return nil, fmt.Errorf("attestation session key: %w", err)
	}
	if _, err := VerifyDevDocument(
		attestation.AttestationDocument,
		c.Root,
		DevExpectation{
			Nonce:            nonce,
			SessionID:        sessionID,
			SessionPublicKey: sessionPublicKey,
			Measurement:      c.Measurement,
		},
		c.now(),
		ClockSkewSeconds*time.Second,
	); err != nil {
		return nil, err
	}

	sealed, err := newSender(sessionID, sessionPublicKey)
	if err != nil {
		return nil, err
	}
	if requestID == "" {
		requestID, err = newUUID()
		if err != nil {
			return nil, err
		}
	}
	if issuedAt == 0 {
		issuedAt = c.now().Unix()
	}
	envelope, err := buildEnvelope(route, requestID, issuedAt, token, payload)
	if err != nil {
		return nil, err
	}
	defer wipe(envelope)
	body, err := sealed.sealRequest(envelope)
	if err != nil {
		return nil, err
	}
	return &Sealed{
		SessionHeader: encodeBase64URL(sessionID),
		EncHeader:     encodeBase64URL(sealed.enc),
		Route:         route,
		Body:          body,
		sender:        sealed,
	}, nil
}

// DoSealed posts a sealed request and returns the decrypted stream. The first
// frame is read eagerly: a sealed error is returned as stream content, as
// before, while a response head is validated and exposed through Stream.Head.
func (c *Client) DoSealed(ctx context.Context, sealed *Sealed) (*Stream, error) {
	route := sealed.Route
	if route == "" {
		route = RouteChat
	}
	if !route.valid() {
		return nil, errors.New("route is not supported")
	}
	request, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		c.BaseURL+route.Path(),
		bytes.NewReader(sealed.Body),
	)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", ContentTypeEnvelope)
	request.Header.Set(HeaderSession, sealed.SessionHeader)
	request.Header.Set(HeaderEnc, sealed.EncHeader)

	response, err := c.httpClient().Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("sealed request status %d", response.StatusCode)
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), ContentTypeFrames) {
		response.Body.Close()
		return nil, errors.New("sealed response has the wrong content type")
	}
	frames, err := sealed.sender.opener()
	if err != nil {
		response.Body.Close()
		return nil, err
	}
	first, err := readFrame(response.Body, frames)
	if err != nil {
		response.Body.Close()
		return nil, err
	}
	if isSealedErrorPayload(first) {
		stream := &Stream{source: response.Body, opener: frames, pending: first}
		return stream, nil
	}
	head, err := parseResponseHead(first)
	if err != nil {
		response.Body.Close()
		return nil, err
	}
	return &Stream{source: response.Body, opener: frames, head: *head, hasHead: true}, nil
}

// Do verifies the core, seals a chat request, and returns the decrypted stream.
func (c *Client) Do(ctx context.Context, token string, payload []byte) (*Stream, error) {
	return c.DoRoute(ctx, RouteChat, token, payload)
}

// DoRoute verifies the core, seals a request for the route, and returns the
// decrypted stream.
func (c *Client) DoRoute(ctx context.Context, route Route, token string, payload []byte) (*Stream, error) {
	sealed, err := c.SealRoute(ctx, route, token, payload, "", 0)
	if err != nil {
		return nil, err
	}
	return c.DoSealed(ctx, sealed)
}

// isSealedErrorPayload reports whether a first frame is a sealed error.
func isSealedErrorPayload(payload []byte) bool {
	var errorEnvelope struct {
		Version int `json:"version"`
		Error   *struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(payload, &errorEnvelope); err != nil {
		return false
	}
	return errorEnvelope.Version == Version && errorEnvelope.Error != nil && errorEnvelope.Error.Code != ""
}

// Stream is a decrypted response body.
type Stream struct {
	source  io.ReadCloser
	opener  *opener
	head    ResponseHead
	hasHead bool
	pending []byte
	err     error
}

// Head returns the sealed response head when the first frame was a head.
func (s *Stream) Head() (ResponseHead, bool) {
	return s.head, s.hasHead
}

// Read decrypts the next frame into p.
func (s *Stream) Read(p []byte) (int, error) {
	for len(s.pending) == 0 {
		if s.err != nil {
			return 0, s.err
		}
		if err := s.next(); err != nil {
			s.err = err
			return 0, err
		}
	}
	count := copy(p, s.pending)
	s.pending = s.pending[count:]
	return count, nil
}

func (s *Stream) next() error {
	plaintext, err := readFrame(s.source, s.opener)
	if err != nil {
		return err
	}
	s.pending = plaintext
	return nil
}

// readFrame reads one length-prefixed sealed frame and decrypts it.
func readFrame(source io.Reader, opener *opener) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(source, header[:]); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length == 0 || uint64(length) > uint64(MaxFrameBody) {
		return nil, errFrameMalformed
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(source, body); err != nil {
		return nil, err
	}
	return opener.openFrame(body)
}

// Close releases the underlying response body.
func (s *Stream) Close() error {
	return s.source.Close()
}

// ReadAll drains the stream.
func (s *Stream) ReadAll() ([]byte, error) {
	defer s.Close()
	return io.ReadAll(io.LimitReader(s, int64(MaxSealedRequest)))
}
