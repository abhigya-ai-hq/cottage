# Local proxy

The OpenAI-compatible endpoint that runs on the user's machine. It verifies the
core's attestation on every request, seals the request, and decrypts the sealed
response. It never talks to Tinfoil and never keeps plaintext beyond the bytes
it hands to the caller.

See `../README.md` for the environment variables and the check commands, and
`../spec/protocol.md` §8 for the wire contract.

## Listener rule

The proxy listens on loopback and serves only loopback names. On every route
(`/v1/chat/completions`, `POST` and `GET /v1/models`, `/v1/audio/speech`,
`/healthz`, and unknown paths):

- `Host` must be `127.0.0.1`, `localhost`, or `[::1]`, with an optional port;
- an `Origin`, when present, must be `http://` with one of those hosts.

Anything else is refused with the OpenAI error shape, `forbidden` 403. The rule
defeats DNS rebinding: a rebind makes an attacker page same-origin, so no CORS
check would apply, but the `Host` the page sends is not a loopback name.

The proxy is for native clients. Send no `Origin` header. App webview origins
(`tauri://localhost`, `http://tauri.localhost`) are refused by design, and so is
a trailing-dot authority (`localhost.`); a webview that needs the proxy calls it
through a native bridge. A loopback `http://` origin is accepted for local
browser tooling.

## Routes and limits

- `POST /v1/chat/completions` seals a JSON object as route `chat`; body limit is
  `MAX_REQUEST_BODY` (4 MiB - 4096). Streaming is selected by `"stream": true`.
- `POST /v1/models` seals a JSON object as route `models`; body limit is 64 KiB.
  `GET /v1/models` remains the static configured model list.
- `POST /v1/audio/speech` seals a JSON object as route `speech`; body limit is
  16 KiB. Response bytes, including binary WAV, are streamed unchanged.
- Unknown `/v1/*` paths return an OpenAI-shaped `not_found` JSON 404.
- All body limits count bytes; an oversized body returns a JSON 413.

Every sealed route attests the core on every request and carries its route in
the envelope. The first decrypted frame is either a sealed error (mapped to the
existing OpenAI error) or a response head with the upstream status and
allowlisted headers. The proxy preserves non-2xx statuses and bodies, copies
`Retry-After` and `X-Tinfoil-Usage-Metrics` when present, chooses a route
content-type fallback when the head omits it, sets `Cache-Control: no-store`,
and adds `X-Accel-Buffering: no` for SSE.

## Response frames

Each response frame is a 4-byte big-endian length followed by a 12-byte random
nonce and the AES-256-GCM ciphertext. The proxy reads the nonce from the frame
and never derives it from the sequence number. A frame that is shorter than a
nonce plus a tag, or longer than 12 bytes plus 64 KiB, is rejected. Logs record
the route, outcome, upstream status, mode, stream flag, stage, and duration;
they never include the prompt, token, or body.
