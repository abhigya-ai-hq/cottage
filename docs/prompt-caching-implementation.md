# Prompt caching implementation

Status: implemented on `feat/prompt-caching`. Scope: the M1 client; no core-proxy or Tinfoil SDK changes.

## Current state

The client already has the key layer (`src/m1/accountSecret.ts`), the local
owner store (`src/m1/accountSecretStore.ts`), Evolu conversation persistence,
and a chat gate that only renders after the workspace is ready. Tinfoil SDK
`2.0.0-rc.6` already supports `user_cache_secret` and preserves a non-empty
per-request value.

## Changes

| File                                                       | Change                                                                                                                                                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/m1/accountSecret.ts`                                  | Add `TINFOIL_CACHE_INFO = "confide/tinfoil-cache-secret/v1"` and `deriveTinfoilCacheSecret(accountSecret)`. Return 64 lowercase hex characters; zero the derived bytes after encoding.                           |
| `src/m1/accountSecret.test.ts`                             | Test deterministic output, 64-hex shape, distinctness from the owner/signing/relay keys, and wrong-length rejection.                                                                                             |
| `src/m1/M1App.tsx`                                         | When the owner is ready, derive `{ userId, secret }` with `useMemo` and pass it to `M1Chat`. It is absent on sign-out and account switch.                                                                        |
| `src/m1/M1Chat.tsx`                                        | Add `cacheSecret?: { userId, secret }` to `M1ChatProps`; forward it only when `userId` matches the signed-in session. Pass the string into `streamChat` options and add it to the dependencies.                  |
| `src/m1/inference.ts`                                      | Add `cacheSecret?: string` to `ChatStreamOptions` and an optional argument to `sendM1Chat`. Build the body through one helper that adds `user_cache_secret` only when it is exactly 64 lowercase hex characters. |
| `src/m1/inference.test.ts`                                 | Field present/absent in streaming and non-streaming bodies; 401 retry sends the identical body; the secret is not in the URL or headers.                                                                         |
| `src/m1/M1Chat.test.tsx`, `src/m1/M1Chat.history.test.tsx` | M1Chat covers present/absent; the history test covers the synced-history path, including the absent case.                                                                                                        |
| `src/m1/M1App.test.tsx`                                    | A ready owner passes the derived secret; sign-out and account switch clear or change it.                                                                                                                         |
| `src/m1/redact.test.ts`                                    | A 64-hex run is redacted from display text.                                                                                                                                                                      |

The secret is derived in memory on unlock. It is never persisted and does not
touch the envelope on the normal reload path. If it is absent, the field is
omitted and the SDK uses its page-lifetime fallback. The M1 path provides it
once `M1App` has registered the signed-in owner; a one-frame fallback during
sign-in is a cache miss, not a leak.

## Verify

```bash
bash scripts/check-boundaries.sh
bun run typecheck
bun test
bun run build
bun run lint
bun run format:check
```

Verified on this branch: boundary check, typecheck, 1,526 tests, and production
build pass. Repo-wide lint/format still report pre-existing failures outside
this change.

Live proxy check: through `http://localhost:8080/` with `gpt-oss-120b`, the
second request reported `cached_prompt_tokens=2096` of `prompt=2122`.

Manual:

- Send two turns in one conversation and check the proxy log (when available)
  for `cached_prompt_tokens > 0` on the second.
- Reload, unlock from the local owner store, restore the conversation, and send
  the next turn. Confirm there is no envelope `GET` and the turn still hits.
- Force a 401 and confirm the retry keeps the field.
- Sign in as a different account and confirm a different namespace.

## Out of scope

- Rotating the cache secret.
- A system prompt or cross-conversation reuse.
- At-rest wrapping of the local Account Secret. That wrapping now exists in
  `src/m1/accountSecretWrap.ts`; this change did not introduce it.
- Proxy-side injection; the body is sealed before it reaches the proxy.

## Decisions

- `sendM1Chat` gets the same optional secret for symmetry and tests, even though
  the UI only streams.
- No client-side cache-hit display; the proxy log is enough for now.
