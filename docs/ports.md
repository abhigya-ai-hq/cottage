# Client ports

The client keeps backend-specific calls behind narrow app-owned interfaces. A
screen depends on the interface; an adapter supplies the implementation.

One port survives the removal of the legacy application:

| Port       | File              | Used by                                                                              |
| ---------- | ----------------- | ------------------------------------------------------------------------------------ |
| `AuthPort` | `src/ports/auth.ts` | M1 web sign-in gate, session restore, sign-out, and in-memory inference token minting |

`AuthPort` owns its types. It does not import a better-auth SDK: the adapter in
`src/adapters/better-auth/` speaks the same-origin HTTP contract and translates
failures into the fixed, safe error codes the gate renders. The native adapter
in `src/adapters/native/m1Session.ts` implements the same interface over Tauri
IPC, which is how the desktop shell reuses the identical gate without a cookie.

Failures cross the port as an `AuthFailure` carrying a code from a closed
allowlist. Backend message text is discarded at the adapter boundary and never
reaches the DOM; `safeAuthMessage` is the only mapping from code to copy.
