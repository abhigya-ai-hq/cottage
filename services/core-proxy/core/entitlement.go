package core

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// Claims is the verified content of an entitlement token.
type Claims struct {
	Subject string `json:"sub"`
	Expiry  int64  `json:"exp"`
	Scope   string `json:"scope"`
}

// entitlementError classifies a token rejection into a fixed reason. The
// message never includes the token or its claims.
type entitlementError struct {
	reason  string
	message string
}

func (e *entitlementError) Error() string {
	return e.message
}

func entitlementFailure(reason, message string) error {
	return &entitlementError{reason: reason, message: message}
}

// entitlementFailureReason reduces an entitlement error to its bounded reason.
func entitlementFailureReason(err error) string {
	var failure *entitlementError
	if errors.As(err, &failure) {
		return failure.reason
	}
	return entitlementReasonMalformed
}

// verifyEntitlement checks a token's signature, expiry, subject, and scope.
//
// Every failure is the same error to the caller: a token is either fully valid
// for this scope or it is rejected.
func verifyEntitlement(token string, publicKey ed25519.PublicKey, now time.Time, requiredScope string) (Claims, error) {
	var zero Claims
	if len(publicKey) != ed25519.PublicKeySize {
		return zero, entitlementFailure(entitlementReasonMalformed, "entitlement public key is missing")
	}
	if len(token) == 0 {
		return zero, entitlementFailure(entitlementReasonMissing, "token length out of range")
	}
	if len(token) > MaxTokenLen {
		return zero, entitlementFailure(entitlementReasonMalformed, "token length out of range")
	}
	payloadPart, signaturePart, found := strings.Cut(token, ".")
	if !found || strings.Contains(signaturePart, ".") {
		return zero, entitlementFailure(entitlementReasonMalformed, "token is not a single payload and signature")
	}
	payload, err := decodeBase64URL(payloadPart)
	if err != nil {
		return zero, entitlementFailure(entitlementReasonMalformed, "token payload is not base64url")
	}
	signature, err := decodeBase64URL(signaturePart)
	if err != nil {
		return zero, entitlementFailure(entitlementReasonMalformed, "token signature is not base64url")
	}
	if len(signature) != ed25519.SignatureSize {
		return zero, entitlementFailure(entitlementReasonMalformed, "token signature has the wrong length")
	}
	if !ed25519.Verify(publicKey, payload, signature) {
		return zero, entitlementFailure(entitlementReasonBadSignature, "token signature rejected")
	}
	var claims Claims
	if err := json.Unmarshal(payload, &claims); err != nil {
		return zero, entitlementFailure(entitlementReasonMalformed, "token claims are malformed")
	}
	if claims.Subject == "" {
		return zero, entitlementFailure(entitlementReasonMalformed, "token subject is missing")
	}
	if claims.Expiry <= now.Unix() {
		return zero, entitlementFailure(entitlementReasonExpired, "token expired")
	}
	if claims.Scope != requiredScope {
		return zero, entitlementFailure(entitlementReasonWrongScope, "token scope rejected")
	}
	return claims, nil
}

// IssueEntitlement signs a token. Only the harness and tests call it: the core
// verifies tokens, it never issues them.
func IssueEntitlement(key ed25519.PrivateKey, subject string, expiry int64, scope string) (string, error) {
	payload, err := json.Marshal(Claims{Subject: subject, Expiry: expiry, Scope: scope})
	if err != nil {
		return "", err
	}
	signature := ed25519.Sign(key, payload)
	return encodeBase64URL(payload) + "." + encodeBase64URL(signature), nil
}
