# Google connectors

Cottage connects to Google's official remote MCP servers for Gmail, Google
Drive, Google Docs, Google Calendar, Google Sheets, and Google Cloud, and to the
native Meet REST API for Google Meet. The client signs in on Google's site,
keeps the token in the OS keychain, and renews it on the device. No Cottage
service receives a token or an authorization code.

All seven entries use one Google OAuth client. They only appear as connectable
when the build carries a Google OAuth client ID and the OAuth client is
configured for this app. Without one, each Google tile shows `Not available on
this build` and makes no connect attempt.

## What the integration uses

| Connector       | Endpoint                                                              | Scopes                                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gmail           | `https://gmailmcp.googleapis.com/mcp/v1self`                          | `gmail.modify`                                                                                                                                                                                               |
| Google Drive    | `https://drivemcp.googleapis.com/mcp/v1self`                          | `drive.readonly`, `drive.file`                                                                                                                                                                               |
| Google Docs     | `https://docsmcp.googleapis.com/mcp/v1self`                           | `documents`, `drive.readonly`, `drive.file`                                                                                                                                                                  |
| Google Calendar | `https://calendarmcp.googleapis.com/mcp/v1self`                       | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly`, `calendar.events`                                                                                                  |
| Google Sheets   | `https://sheetsmcp.googleapis.com/mcp/v1self`                         | `drive.readonly`, `drive.file`, `spreadsheets.readonly`, `spreadsheets`                                                                                                                                      |
| Google Meet     | Meet REST API (native)                                                | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/meetings.space.created`, `https://www.googleapis.com/auth/meetings.space.readonly`, `https://www.googleapis.com/auth/meetings.space.settings` |
| Google Cloud    | Six official remote MCP endpoints (see [Google Cloud](#google-cloud)) | `https://www.googleapis.com/auth/cloud-platform`                                                                                                                                                             |

The five Workspace `/mcp/v1self` endpoints omit tools that always require
interactive approval. Cottage does not implement MCP elicitation, so Gmail
send, forward, and reply, which are only on `/mcp/v1`, are not available. Reads,
drafts, labels, Drive file creation and updates, Docs edits, Calendar events,
and Sheets updates are.

## Google Meet

Google Meet is a native connector against the Meet REST API rather than an MCP
server. Creating and reading Meet spaces works with the scopes in the table.
Recordings, transcripts, and smart notes need a Google Workspace edition or
add-on that includes those features; without it, those capabilities are not
available.

## Google Cloud

Google Cloud is one connector made from six official remote MCP servers that
share one Google OAuth grant with the
`https://www.googleapis.com/auth/cloud-platform` scope:

| Product                  | Endpoint                                |
| ------------------------ | --------------------------------------- |
| BigQuery                 | `https://bigquery.googleapis.com/mcp`   |
| Compute Engine           | `https://compute.googleapis.com/mcp`    |
| Google Kubernetes Engine | `https://container.googleapis.com/mcp`  |
| Cloud Run                | `https://run.googleapis.com/mcp`        |
| Cloud Logging            | `https://logging.googleapis.com/mcp`    |
| Cloud Monitoring         | `https://monitoring.googleapis.com/mcp` |

The Google account must have access to the projects and resources it uses, and
the relevant Google Cloud APIs must be enabled in the project before
connecting.

## Create the OAuth client

Do this once in a Google Cloud project owned by Cottage. The same client serves
all seven Google connectors.

1. In the Cottage project, enable the APIs for the Workspace and Meet connectors
   you ship: Gmail, Google Drive, Google Docs, Google Calendar, Google Sheets,
   and Google Meet.
2. Enable each MCP service behind the Workspace endpoints in the table above.
   For Google Cloud, enable the six Google Cloud APIs used by the connector in
   each project where people connect, and make sure the signed-in account has
   access to them.
3. Configure the OAuth consent screen. Add the scopes in the table above. Many
   of these scopes are restricted or sensitive, so Google verification may be
   required before people outside the project's test list can connect.
4. Create an OAuth client of type **Desktop app**. Desktop clients are public
   clients. Google still requires their generated client secret at the token
   endpoint, so Cottage compiles it into the installed binary. It is not a user
   credential, not secret storage, and no backend stores it.
5. On the OAuth client, select **Use this client for an AI-powered agent**.
6. Copy the client ID and client secret. Both are deployment configuration,
   not user secrets, but keep them out of the repository.

## Build with the client credentials

Set `COTTAGE_GOOGLE_CLIENT_ID` and `COTTAGE_GOOGLE_CLIENT_SECRET` in the
environment that runs the Tauri build:

```bash
COTTAGE_GOOGLE_CLIENT_ID=<desktop-client-id> \
COTTAGE_GOOGLE_CLIENT_SECRET=<desktop-client-secret> \
bun run tauri build
```

Both values are read at compile time with `option_env!`. A release build does
not fall back to runtime variables, so a shipped binary keeps presenting the
project it was built with. A missing ID fails closed: every Google tile shows
`Not available on this build` and makes no connect attempt. A missing secret
fails the token exchange, so set both.

## Sign-in and renewal

Sign-in uses OAuth 2.1 authorization code with PKCE `S256` on the bare loopback
origin (`http://127.0.0.1:<port>/`). Google's desktop client accepts only that
loopback form; other connectors keep the shared `/auth/callback` path. Cottage
requests an offline grant, so it can renew the one-hour access token without
asking the person to sign in again. The refresh token stays in the OS keychain.
A withdrawn grant is cleared locally and the tile shows Reconnect needed.

## Platforms

Desktop and Android take the same loopback return: the browser runs on the same
device as the app, so the redirect reaches the listener. On Android the token is
stored in a per-entry Android Keystore slot next to the session token. iOS still
reports that connecting an app is not available on this device, because this
build ships neither a callback path nor a connector token store there.

Android freezes a cached app when Chrome comes to the front. The loopback
listener's socket stays bound, but the process never runs to answer it, so the
consent page waits on a redirect target that cannot reply. A connector sign-in
therefore holds a `dataSync` foreground service for the attempt's five-minute
window, shown as a low-priority "Finishing sign-in" notification. The service
stops when the callback completes, the sign-in is cancelled, or six minutes
pass. Desktop has no cached-process freeze and does not start it.

On Android the connector HTTP clients verify certificates against the bundled
Mozilla root set instead of the platform verifier, which rejects some production
certificates there. Without that setup discovery fails and every tile reports
that the app could not be reached.

A build only offers Google sign-in when `COTTAGE_GOOGLE_CLIENT_ID` was set when
it was compiled; see
[`android-build.md`](android-build.md#embedding-connector-client-credentials).
Without it the tiles still appear and show `Not available on this build`; no
connect attempt is made.

## Verifying a build

1. Connect each covered Google connector with a test Google account.
2. List the tools for each connection.
3. Run one read, then one write where the connector supports it: create a draft,
   create a Drive file, update a Doc, create a Calendar event, update a Sheet,
   create a Meet space, and query one Google Cloud resource.
4. Restart the app after the access token has expired and run another read.
   The connection should renew without a new sign-in.

Record the result with the release checks. The Google rows stay
`REVIEW (client id)` until all seven connectors complete end to end.

## Not covered

Google Slides, Google Chat, Google Tasks, and Google People remain not covered.
They use the same path but are not part of this integration. Third-party
Workspace MCP servers are rejected: mail and file content would pass through a
party other than Google.

## `redirect_uri_mismatch`

Google reports this when the OAuth client is not a **Desktop app** client, or
when the redirect is not the bare loopback origin. Check the client type first:
a Web application client cannot use a loopback redirect. Cottage sends
`http://127.0.0.1:<port>/`, with no path, and does not register a redirect URI
in the console.
