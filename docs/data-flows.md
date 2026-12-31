# Client network and data flows

This document describes what the Cottage client sends over the network and
where data is stored. It is a factual engineering summary, not a privacy policy
or terms of service.

## Configurable endpoints

The client is not hard-wired to one deployment. Origin and service endpoints
come from build-time configuration (`.env.example` documents the variables).
A production web build is normally same-origin with its configured services;
the native shells adopt the origin reported by the Rust auth client so the
webview and auth client cannot point at different deployments.

- `VITE_APP_ORIGIN` sets the primary app/auth origin (target default
  `https://app.cottage.abhigya.ai`).
- `VITE_MARKETING_ORIGIN` sets the marketing origin (target default
  `https://cottage.ai`).
- `VITE_AUTH_BASE_URL` sets the auth base path, default `/api/auth`.
- `VITE_PROXY_URL` sets the attested core proxy used for inference.
- `VITE_ENVELOPE_URL` and `VITE_PROXY_URLS` set envelope storage services.
- Relay endpoints (`VITE_RELAY_WS_URLS` and related variables) configure Evolu
  sync. Production builds require `wss://` relays and HTTPS HTTP bases;
  loopback and plain `ws://` endpoints are development-only.
- The default build is fail-closed and names no upstream host or trust root.
  Missing or unverifiable trust data fails closed.

## Authentication

- **Web:** the client uses the configured auth service at `/api/auth` with a
  same-origin cookie session. The web cookie gate cannot authenticate the
  Tauri `tauri://` origin.
- **Native (Tauri):** the Rust shell uses the device-authorization flow with
  the configured auth backend. Session tokens are kept in the OS credential
  store: Keychain on macOS and iOS, Credential Manager on Windows, Secret
  Service on Linux, and Android Keystore with AES-256-GCM on Android. The
  OAuth/auth-session plugin validates that the URL belongs to the pinned API
  origin before handing the session to the OS.
- **Account Secret:** a random Account Secret is sealed in an opaque envelope
  stored on the configured envelope services and indexed per account in
  IndexedDB/browser storage. A user-held recovery key unlocks the envelope on a
  fresh device. Conversation history is encrypted by Evolu and synced through
  the configured relays.

## Tinfoil attestation and inference

Chat sends messages through the configured core proxy (`VITE_PROXY_URL`):

- Before using the proxy, the client fetches `GET /attestation` from the proxy
  origin and verifies the attestation document against the configured trust
  root or pinned release measurement.
- Requests and responses are sealed in the client-proxy envelope protocol;
  plaintext prompts and model output are not meant to be readable by the proxy.
- The proxy forwards inference to Tinfoil. Production Nitro attestation is not
  deployed in this development build. The transitional transport stays
  fail-closed and is not verified end-to-end encryption.
- Model-provided tools can make outbound requests from the native host or
  proxy as required by the feature in use; the client does not add hidden
  analytics or feature-flag endpoints.

## Evolu sync relays

Encrypted Evolu data is synchronized over the configured relay WebSocket and
HTTP endpoints. Relay pass registration and challenge/response use the
configured `/api/relay/pass` endpoint. Relays store encrypted envelopes; the
client does not send plaintext conversation history to relays. Sync endpoints,
like auth and proxy endpoints, are operator-configured and can be replaced in a
self-hosted or test deployment.

## Connector OAuth

The Connectors page lists a fixed catalog of providers. Connecting a provider
starts a native flow:

- The native shell opens the provider's authorization URL in the OS browser or
  in an Android Custom Tab / iOS Auth Tab session, with a loopback callback
  where supported.
- The provider redirects back to the loopback callback or app deep link; the
  client completes the exchange through the native connector commands and
  stores the resulting credential in the native shell.
- OAuth discovery metadata (`/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-authorization-server`) is fetched from the provider or
  authorization server origin when needed. Connector calls are made from the
  native shell to the provider's endpoint.
- Provider marks are shown only to identify the service; see
  `THIRD_PARTY_NOTICES.md`.

Slack and Zoom use a user-supplied OAuth app instead of build credentials. The
connect sheet collects the app's client ID and secret, the callback is fixed at
`http://127.0.0.1:53682/auth/callback`, and the credentials are stored in the
system keychain only after a successful sign-in and removed on disconnect. See
[`connectors-setup.md`](connectors-setup.md) for build-time credentials,
redirect URLs, and provider requirements.

Connector credentials never go to the core proxy unless a tool call requires
the native shell to contact that provider.

## Billing links

The client does not collect or store card numbers or payment secrets. Billing
actions open operator-configured checkout or store pages:

- **Web:** the Plan page can open a Razorpay checkout (`checkout.razorpay.com`)
  configured by the billing backend for subscription changes; entitlement and
  payment confirmation remain server-side.
- **Android:** Play Billing subscriptions go through
  `tauri-plugin-android-iap`; subscription management opens Google Play
  (`https://play.google.com/account/subscriptions`).
- **iOS:** in-app purchases go through the StoreKit bridge
  (`tauri-plugin-iap`); subscription management opens the App Store account
  page.

## External release prerequisites

A hosted privacy policy, terms of service, App Store privacy answers, and
Google Play Data Safety declaration are maintained by the service operator
outside this repository. They must be published and kept consistent with the
deployed services and the shipped binary before a public release. This file is
not a legal policy and makes no privacy or retention commitments on behalf of
any deployment.

Mobile releases additionally require these real, audited prerequisites; do not
fabricate values or commit test fixtures:

- **Universal links and App Links.** Publish Apple's
  `https://app.cottage.abhigya.ai/.well-known/apple-app-site-association` with non-empty
  `applinks.details` built from the real Apple Team ID and bundle ID
  `ai.cottage.app`, and Android's
  `https://app.cottage.abhigya.ai/.well-known/assetlinks.json` listing package
  `ai.cottage.app` with the real Android signing certificate SHA-256
  fingerprint(s). The tracked `public/.well-known/apple-app-site-association`
  carries the real Apple app ID and callback component; `assetlinks.json` stays
  an empty placeholder until the real Android fingerprint exists.
- **iOS associated domains.** The iOS entitlement
  `com.apple.developer.associated-domains` must list `applinks:app.cottage.abhigya.ai`,
  matching the provisioning profile capability.
- **Apple privacy manifest.** Add `PrivacyInfo.xcprivacy` only after the
  required binary API and collected-data audit; its declarations and the App
  Store Connect privacy answers must match the actual implementation and
  bundled SDKs.
- **Store privacy disclosures.** Complete the App Store privacy answers and the
  Google Play Data Safety form from the real implementation and permissions,
  consistent with this document.
- **Preflight.** Run `scripts/release/check-mobile-release.sh` for mobile
  targets; desktop builds are not gated by it.
