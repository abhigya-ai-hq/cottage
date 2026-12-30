# Security policy

Report vulnerabilities privately via GitHub's **Security → Report a vulnerability**. Do not open a public issue or include secrets, credentials, or real user data.

## Scope

In scope: client code in `src/` and `src-tauri/`, and the attested proxy in `services/core-proxy/`, including protocol, attestation, relay, storage, sessions, and release scripts.

Out of scope: hosted backend and infrastructure, third-party dependencies without actionable impact here, DoS, spam, social engineering, physical attacks, and reports requiring production accounts or data.

No production attestation is deployed. Dev mode is a test harness, not a security claim; a client that accepts an unverified server is in scope.

Use `main` or the latest tagged release. Include commit, platform, impact, reproduction steps, and redacted logs. Do not test production accounts or real user data. There is no bug bounty or response SLA. Good-faith research following this policy is safe harbor.

Never commit secrets. Rotate any exposed secret before reporting it privately.
