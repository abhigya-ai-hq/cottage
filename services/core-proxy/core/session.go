package core

import (
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/rand"
	"errors"
)

// hpkeKEM is the only KEM this protocol uses.
var hpkeKEM = hpke.DHKEM(ecdh.X25519())

var (
	errTooLarge        = errors.New("payload too large")
	errFrameMalformed  = errors.New("malformed frame")
	errSealedRejected  = errors.New("sealed body rejected")
	errUnknownProtocol = errors.New("unsupported protocol version")
)

// receiver is the core half of one sealed session.
//
// It holds two directional AEADs, never the HPKE context itself: the context
// exists only long enough to export the session secret, so a leaked receiver
// cannot re-run the key schedule for another direction.
type receiver struct {
	sessionID []byte
	c2s       cipher.AEAD
	s2c       cipher.AEAD
	next      uint64
}

// newReceiver sets up the core half from a client's encapsulated key.
func newReceiver(sessionID, enc []byte, private hpke.PrivateKey) (*receiver, error) {
	if len(sessionID) != SessionIDLen {
		return nil, errors.New("session id must be 16 bytes")
	}
	context, err := hpke.NewRecipient(enc, private, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(HPKEInfo))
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
	c2s, err := newGCM(c2sKey)
	if err != nil {
		return nil, err
	}
	s2c, err := newGCM(s2cKey)
	if err != nil {
		return nil, err
	}
	return &receiver{sessionID: append([]byte(nil), sessionID...), c2s: c2s, s2c: s2c}, nil
}

// openRequest decrypts the sealed request envelope. The caller must wipe the
// returned plaintext when it is done with it.
func (r *receiver) openRequest(ciphertext []byte) ([]byte, error) {
	if len(ciphertext) == 0 || len(ciphertext) > MaxSealedRequest {
		return nil, errTooLarge
	}
	plaintext, err := r.c2s.Open(nil, gcmNonce(0), ciphertext, requestAAD(r.sessionID))
	if err != nil {
		return nil, errSealedRejected
	}
	return plaintext, nil
}

// sealFrame encrypts the next response frame and returns its body: a random
// 12-byte nonce followed by the ciphertext, without the 4-byte length prefix.
//
// The nonce is random per frame rather than derived from the sequence number,
// so a frame can never share a key and nonce with another frame, even a frame
// sealed on an error path for a session that already answered. The sequence
// number stays in the AAD, so reordering and replay are still rejected.
func (r *receiver) sealFrame(plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 || len(plaintext) > MaxFramePlaintext {
		return nil, errTooLarge
	}
	nonce := make([]byte, FrameNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	sequence := r.next
	ciphertext := r.s2c.Seal(nil, nonce, plaintext, responseAAD(r.sessionID, sequence))
	r.next++
	return append(nonce, ciphertext...), nil
}
