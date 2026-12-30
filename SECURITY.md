# Security policy

## Scope

This repository contains the **client** and the open-source **attested proxy
service** under `services/core-proxy/`.

In scope:

- Client-side code execution and data handling in `src/` and `src-tauri/`
- Proxy protocol, attestation verification, sealing, relay, local proxy, and
  gateway code under `services/core-proxy/`
- Tauri command, capability, and deep-link handling
- Local storage, session handling, and client-side cryptography as implemented
  in this repository
- Build and release scripts that affect the shipped client or proxy
- Dependency or supply-chain issues that are actionable in this repository

Out of scope:

- Removed legacy upstream services, enclaves, and APIs
- The hosted Cottage backend, authentication service, database, control plane,
  billing, KMS policy, or infrastructure; the open-source proxy code is in scope,
  its deployment is not. Client-side handling of responses remains in scope.
- Vulnerabilities in third-party dependencies that have no actionable impact
  here (report them upstream, and tell us if the client needs to mitigate)
- Denial-of-service, spam, social engineering, and physical attacks
- Reports that require a production account, production data, or a deployed
  service that does not exist yet

## Attestation status

> [!WARNING]
> This repository is under development. Production Nitro attestation is **not
> deployed**. The dev attestation mode is a test harness, not a security claim.
> Do not send secrets, private keys, API tokens, customer data, personal data,
> or live credentials in a report. Do not test against production accounts or
> real user data.

The client still has no active Cottage trust anchors in this build. The proxy
service is designed around compile-time `off`, `dev`, and `nitro` attestation
modes; only `nitro` is a production security claim, and it is not deployed yet.
A report that the client accepts an unverified server is a vulnerability, not
expected transitional behavior. State the exact build, attestation mode, and
observed behavior.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Include:
   - affected commit or version, and platform (web, macOS, Windows, Linux, iOS,
     Android, local proxy, core proxy, or gateway)
   - a concise description and expected impact
   - reproduction steps or a minimal proof of concept
   - any relevant logs with secrets and personal data removed

Do **not** open a public issue for a suspected vulnerability. If private
reporting is unavailable, open a minimal public issue asking for a private
channel, without technical details.

We will acknowledge a complete report when we can, investigate, and coordinate
disclosure. This is a volunteer-run public project: there is no bug bounty and
no guaranteed response or fix deadline. Please give us a reasonable window
before publishing.

## Safe harbor

We will not pursue legal action for good-faith security research that follows
this policy, stays within the scope above, avoids privacy violations and service
disruption, and gives us a chance to fix the issue before disclosure. This does
not authorize testing third-party services or accessing data that is not yours.

## Supported versions

| Version | Supported |
| --- | --- |
| `main` and the latest tagged release | Yes |
| Older commits and forks | No |

Reports should be reproducible against a current commit. Include the commit SHA
when possible.

## Handling secrets

Never commit or transmit:

- private keys, seed phrases, recovery codes, or signing certificates
- API tokens, session cookies or session tokens, or `.env` contents
- customer data, personal data, or internal URLs
- Apple or Android signing material

If you accidentally expose a secret, revoke or rotate it first, then report the
exposure privately. Removing it from Git history alone does not make it safe.
