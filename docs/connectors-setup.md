# Connector setup and requirements

Cottage connectors run on this device. Connector sign-in, token exchange,
token renewal, and connector calls happen in the native shell. No Cottage
backend or proxy is involved in connector sign-in, and no Cottage service
receives a connector token, authorization code, or user-supplied OAuth app
secret.

[Google connectors](connectors-google.md) documents Google endpoints, scopes,
and the Google OAuth client steps. This file covers build-time credentials, the
Slack and Zoom in-app setup, OAuth redirect URLs, and provider requirements.

## Build-time credentials

| Connectors                                                                                  | Build-time values                                                     |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Gmail, Google Drive, Google Docs, Google Calendar, Google Sheets, Google Meet, Google Cloud | `COTTAGE_GOOGLE_CLIENT_ID` and `COTTAGE_GOOGLE_CLIENT_SECRET`         |
| OneDrive, Outlook, Microsoft Teams, Azure                                                   | `COTTAGE_MICROSOFT_CLIENT_ID` (public client; no client secret)       |
| Slack, Zoom                                                                                 | None. The person supplies their own OAuth app credentials in the app. |

Read the Google and Microsoft values at compile time. Never commit client IDs,
client secrets, `.env` values, or build environment files to the repository;
pass them in the environment that runs the Tauri build. A release build does
not fall back to runtime variables. For build examples, see
[`connectors-google.md`](connectors-google.md#build-with-the-client-credentials)
and [`android-build.md`](android-build.md#embedding-connector-client-credentials).

Missing Google or Microsoft build credentials do not fail the build. Each tile
that depends on the missing value shows `Not available on this build` in the
picker and makes no connect attempt. A missing Google client secret fails the
token exchange after sign-in, so set both Google values together. Slack and
Zoom never depend on build credentials.

## OAuth redirect URLs

| Connectors                                                                                  | Flow                                              | Redirect URL                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| Gmail, Google Drive, Google Docs, Google Calendar, Google Sheets, Google Meet, Google Cloud | Google OAuth 2.1 with PKCE `S256`, desktop client | `http://127.0.0.1:<port>/` — dynamic loopback port, bare origin, no path |
| OneDrive, Outlook, Microsoft Teams, Azure                                                   | Microsoft OAuth 2.1 with PKCE, public client      | `http://127.0.0.1:<port>/auth/callback` — dynamic loopback port          |
| Slack                                                                                       | User OAuth app with user token scopes             | `http://127.0.0.1:53682/auth/callback` — fixed port                      |
| Zoom                                                                                        | User OAuth app                                    | `http://127.0.0.1:53682/auth/callback` — fixed port                      |

Google's desktop client accepts only the bare loopback origin, so no redirect
URI is registered in the Google Cloud console. Slack and Zoom share the fixed
port 53682 and the `/auth/callback` path, so only one of them can be signing in
at a time. If the port is in use, the sheet says "The local sign-in port is in
use. Close the other sign-in and try again." Dynamic MCP providers use the
provider's discovery flow and the shared `/auth/callback` path.

## Slack and Zoom app setup

Slack and Zoom do not use build-time credentials. Each person creates an OAuth
app in their own account and enters its Client ID and Client Secret in the
setup step of the connect sheet. The sheet shows the exact callback URL, the
exact required scopes, the numbered steps below, and the two credential fields.
The Client Secret field is a password input and is never logged.

Credentials are held in the connect sheet only until sign-in succeeds. Nothing
is persisted before successful sign-in. After a successful sign-in, the app
credentials are stored in the system keychain and removed on disconnect. The
connect sheet never writes them to URL, storage, or logs. Missing or incomplete
credentials return the sheet to setup with "Add this app's client ID and secret
to connect."

### Slack

Use an internal Slack app for the workspace, or a Marketplace app installed in
it. The app requests user token scopes, not bot scopes.

1. Open `https://api.slack.com/apps` and create or open an internal app for the
   workspace.
2. Add this callback URL under OAuth & Permissions:
   `http://127.0.0.1:53682/auth/callback`, with a Copy control.
3. Add these scopes under User Token Scopes:

   ```text
   search:read.public
   search:read.private
   search:read.mpim
   search:read.im
   search:read.users
   search:read.files
   files:read
   emoji:read
   chat:write
   channels:history
   groups:history
   mpim:history
   im:history
   channels:read
   groups:read
   im:read
   mpim:read
   channels:write
   groups:write
   im:write
   mpim:write
   reactions:read
   reactions:write
   pins:read
   pins:write
   canvases:read
   canvases:write
   users:read
   users:read.email
   lists:read
   lists:write
   todos:read
   todos:write
   files:write
   ```

4. From Basic Information, copy Client ID and Client Secret into the fields
   below.

A workspace admin may need to approve or install the app.

### Zoom

The app requests 22 scopes covering meetings, cloud recording, docs, notes,
Hub, search, and workflows.

1. Open `https://marketplace.zoom.us/develop/create` and create or open a
   General App.
2. Add this callback URL under Basic Information:
   `http://127.0.0.1:53682/auth/callback`, with a Copy control.
3. Add these scopes in Scopes:

   ```text
   cloud_recording:read:list_user_recordings
   cloud_recording:read:content
   meeting:write:meeting
   meeting:update:meeting
   meeting:delete:meeting
   meeting:update:in_meeting_controls
   meeting:read:search
   meeting:read:assets
   docs:write:import
   docs:read:export
   docs:read:list_file_collaborators
   docs:write:collaborator
   docs:update:collaborator
   docs:delete:collaborator
   my_notes:read:content
   hub:read:content
   hub:write:content
   agentic_search:read:search
   agentic_search:read:ask
   workflow:read:definition
   workflow:read:list_definitions
   workflow:write:definition
   ```

4. Copy Client ID and Client Secret into the fields below.

Some Zoom features need a paid plan or license.

## Provider requirements and caveats

### Microsoft Graph and Azure

Microsoft connectors use the build's public client ID. No client secret is
compiled in.

| Connector       | Surface                                         | Scopes                                                                                                                                           | Requirements                                                                                                       |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| OneDrive        | Microsoft Graph (native)                        | `User.Read`, `Files.ReadWrite`, `offline_access`                                                                                                 | None beyond the Microsoft account and build client ID.                                                             |
| Outlook         | Microsoft Graph (native)                        | `User.Read`, `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`, `offline_access`                                                              | None beyond the Microsoft account and build client ID.                                                             |
| Microsoft Teams | Microsoft Graph (native)                        | `User.Read`, `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All`, `ChannelMessage.Send`, `Chat.ReadWrite`, `offline_access` | Needs a work or school account. Some permissions need administrator consent.                                       |
| Azure           | Azure Resource Manager REST (native, read-only) | `https://management.azure.com/user_impersonation`, `offline_access`                                                                              | Lists subscriptions, resource groups, and resources, and gets one resource. Administrator consent may be required. |

### Other requirements

- **Google Meet.** Uses the native Meet REST API. Recordings, transcripts, and
  smart notes need a Google Workspace edition or add-on that includes them.
- **Google Cloud.** Uses six official remote MCP servers with one Google OAuth
  grant and the `https://www.googleapis.com/auth/cloud-platform` scope. Enable
  the Google Cloud APIs you use, and use an account with access to the projects
  and resources involved.
- **Loom.** Uses the Atlassian Rovo MCP server at
  `https://mcp.atlassian.com/v2/mcp?tools=all`, filtered to Loom tools. The
  Loom workspace must be linked to an Atlassian site, and sign-in happens with
  Atlassian. Scopes: `read:loom:agent-interface` and
  `write:loom:agent-interface`.
- **Slack.** Needs an internal or Marketplace app for the workspace, user token
  scopes, and possibly workspace administrator approval.
- **Zoom.** Needs a Zoom General App and its scopes. Some features need a paid
  plan or license.

Cottage does not include HubSpot, Salesforce, or AWS connectors.

## No backend or proxy involvement

Connector setup and OAuth do not use the Cottage core proxy or any Cottage
backend service. The native shell opens the provider's authorization page in
the system browser, listens on the loopback callback, exchanges the code, and
stores tokens and any Slack or Zoom app credentials in the system keychain.
Connector calls go from the native shell to the provider. Nothing in this flow
is proxied through Cottage.
