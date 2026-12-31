# Connections

The surface where a person connects an app so the agent can act in it. This file
covers the Connectors page, the tiles, the provider marks, the connect sheet, the
consent copy, and how a connector call appears in chat.

Direction is unchanged: Quiet Instrument, one coral signal, Manrope, radii
8/12/16. Nothing here introduces a new type scale, card, or colour.

## Where it lives

A top-level **Connectors** destination in the sidebar rail, above Projects, and a
page in the main column — not a sheet and not a settings tab. It follows the
project page: the rail stays, the page covers the chat column, and Back returns
to the chat. Selecting a conversation, a project or a new chat leaves the page.
On a desktop the active rail row toggles the page closed; where the page draws
its Back control (compact, or a collapsed rail) that returns as well.

The destination is absent in a build without the connector runtime (the browser),
where the capability is `absent`. Settings → Data keeps one row that names
**Connectors** and opens the page; there is no second list in Settings.

## The page

One reading column, wider than prose because it holds a grid:

| Part      | Content                                            |
| --------- | -------------------------------------------------- |
| Header    | `Connectors` at the display step                   |
| Search    | One field, always present, filtering both sections |
| Connected | The saved accounts, in the native list's order     |
| Catalog   | The closed catalog grouped by `category`           |

Catalog categories read in one fixed order: **Productivity**, **Communication**,
**Teams**, **Business**, **Developer**. A category keeps the catalog's own order
and is omitted when empty. A provider that is already connected appears in
Connected and is not offered a second time in the catalog.

The full catalog has 41 entries. Two are address-only entries (Vana and Home
Assistant), and entries this build cannot serve are also left out: address-only
entries, fixed-registration providers without a client identity, and providers
missing their build credentials. The picker only shows entries this build can
actually connect. Category counts including the hidden entries are Productivity
16, Communication 7, Teams 3, Business 6, and Developer 9.

The search field is the larger field (44 px on a phone, 40 px from 640 px) with a
magnifier at its leading edge and a clear control at its trailing edge once
there is a value.
Search matches the provider name or the catalog summary. With no match the page
says so in one line; empty sections disappear rather than standing as headings.

The scroll ends below the last tile. The page contributes its 24/32 px inset,
and the last section adds one 32 px end step, so the final row never sits against
the window edge or the phone's home indicator.

## Tiles

Each provider is a tile, not a row and not a card in a card stack. A catalog
tile is one control: the whole face is focusable, Enter opens the connect sheet,
and the focus ring is the standard 2 px signal ring. A saved account tile is a
plain face with one control, `Disconnect`; the rest of the tile is inert.

| Slot      | Content                                                               | Type                        |
| --------- | --------------------------------------------------------------------- | --------------------------- |
| Mark      | The provider mark inside a bordered housing                           | 44 px housing, 24 px mark   |
| Name      | The provider name                                                     | body / 600                  |
| Secondary | The catalog summary, or the written state for a saved account         | xs / secondary              |
| Action    | A 20 px plus for `Connect`, `Disconnect` as a text button, or nothing | xs / 500 / signal or danger |

The housing is 44 px — one name line (24 px) plus one secondary line (20 px) — so
the mark covers the two-line text block beside it. A saved account writes its
state in the secondary slot; a catalog entry writes what the app is for, which is
already published in the catalog and needs no second list.

States are written, never a pill: `Connected`, `Reconnect needed`. A state must
be readable without hovering, and `Reconnect needed` is the one state that takes
the warning ink. A saved account tile has no hover or pointer except on its
`Disconnect` control.

A provider this build cannot serve has no tile at all. Unavailable catalog
entries and unsupported saved accounts are filtered out of the page, so the UI
never offers a control that cannot act and never shows a dead provider.

`Connect` is a plus, not a word: the icon is decorative and the control keeps the
word for assistive technology. `Disconnect` stays text because it acts directly
on the saved account rather than opening a flow. It is the only control on a
saved account tile; choosing the tile elsewhere does nothing.

The grid is one column at 390 px, two from 700 px, three from 1100 px, with the
16 px item gap. Tiles share one height so the mark, the name and the action line
align across a row, and a long name truncates with the full name as its title.

Two entries need a user-supplied address (Vana, Home Assistant). This build
cannot start them, so the catalog command leaves them out and the picker never
draws a tile for one. The same rule applies to catalog entries without build
credentials and to saved accounts whose provider this build cannot refresh: they
stay out of the page, because a Connect that cannot finish is not a control.

## Provider marks

Each tile carries the provider's mark in a 44 px housing. Marks are drawn from
`currentColor` inside the housing, where the shape is monochrome, and carry the
brand's own colour where the brand publishes one.

- The simple-icon paths come from **Simple Icons** (CC0-1.0), a build dependency
  recorded in `THIRD_PARTY_NOTICES.md`. The remaining marks are local paths or an
  embedded 32 px raster from the sources recorded there. No logo is fetched at
  runtime.
- A mark is drawn in the brand's published hex. A near-black mark (Notion,
  GitHub, Vercel) is drawn in the surrounding ink instead, so it stays visible in
  dark. Simple Icons publishes one path, so a mark is one flat colour: Gmail is
  red, never four-colour. Monday keeps its three brand colours.
- The map is explicit, id → icon, for the 41 catalog ids. Thirty-two ids use an
  icon from the installed Simple Icons package: Airtable, Atlassian, ClickUp,
  Cloudflare, Dropbox, Evernote, Gmail, GitHub, GitLab, Google Calendar, Google
  Cloud, Google Docs, Google Drive, Google Meet, Google Sheets, Home Assistant,
  Intercom, Linear, Loom, Miro, Notion, PayPal, Sentry, Square, Stripe,
  Supabase, Todoist, Vercel, Wix, WordPress, Zapier, Zoom.
- Eight more visible ids use local marks from `connectorLocalMarks.ts`: OneDrive,
  Outlook, Microsoft Teams, Azure and Slack (Simple Icons 11.15.0 paths), Monday
  (SVG Logos), YNAB (selfh.st Icons), and Privacy.com (official favicon PNG,
  embedded as a data URI). All 39 visible ids therefore have a mark. Hidden Vana
  and unknown ids have none and use a monogram: the provider's initial in the
  housing, at the micro step, uppercase.
- The mark is decorative; the tile always writes the name beside it, so the svg
  carries no accessible name.

The marks remain their owners' trademarks and are used nominatively, only to
identify the service a connection belongs to. A mark is not a claim of
endorsement and is never used as decoration.

## Disconnecting

A connected tile writes `Disconnect` as its action. Only that control acts; the
rest of the tile is inert. Choosing it disconnects that app directly, with no
sheet: the tile leaves Connected and the app returns to the catalog. While the
native call is in flight the tile reads `Disconnecting…` and ignores presses. A
failed disconnect leaves the tile in place and paints one sentence above the
list. The account id, state label, and action count are not shown; the tile
already carries the state.

## The connect sheet

One sheet. It opens from the tile that was chosen. Most providers open on
Consent; Slack and Zoom open on Setup first; GitHub (API key) shows its token
field instead of a browser round trip.

1. **Setup (Slack and Zoom only).** These two connectors use an OAuth app the
   person creates and owns, so the build ships no credentials for them. The
   provider mark and name head the body. The sheet shows the exact callback
   `http://127.0.0.1:53682/auth/callback` with a Copy control, the exact
   required scopes, crisp numbered steps, and Client ID and Client Secret
   fields; the secret field is a password input. The scope list is the
   connector's setup scopes: Slack's 34 user token scopes and Zoom's 22 setup
   scopes, as listed in [`connectors-setup.md`](../connectors-setup.md). Setup
   has Cancel and Continue only. Cancel closes the sheet; Continue moves to
   Consent with the credentials held only in component state. The trust line
   appears once. The client never writes the credentials to URL, storage, or
   logs. They are saved in the system keychain only after a successful sign-in
   and removed on disconnect. Leaving the sheet or entering Waiting after a
   successful start clears the secret.

   Slack steps:
   1. Open `https://api.slack.com/apps` and create or open an internal app for
      the workspace.
   2. Add this callback URL under OAuth & Permissions:
      `http://127.0.0.1:53682/auth/callback`, with a Copy control.
   3. Add these scopes under User Token Scopes: Slack's 34 user token scopes
      listed in [`connectors-setup.md`](../connectors-setup.md).
   4. From Basic Information, copy Client ID and Client Secret into the fields
      below.

   Below the steps and before the credential fields, the sheet shows this note:
   "A workspace admin may need to approve or install the app."

   Zoom steps:
   1. Open `https://marketplace.zoom.us/develop/create` and create or open a
      General App.
   2. Add this callback URL under Basic Information:
      `http://127.0.0.1:53682/auth/callback`, with a Copy control.
   3. Add these scopes in Scopes: Zoom's 22 setup scopes listed in
      [`connectors-setup.md`](../connectors-setup.md).
   4. Copy Client ID and Client Secret into the fields below.

   Below the steps and before the credential fields, the sheet shows this note:
   "Some Zoom features need a paid plan or license."

   Missing or incomplete app credentials return to this state with "Add this
   app's client ID and secret to connect."

2. **Consent.** The provider mark and name head the body. Then one sentence
   naming what the agent can reach, built from the catalog summary: "The agent
   can use Notion for workspace pages, databases, and search." Then one line
   naming where the sign-in happens: "Sign-in happens in your browser on
   Notion's site." Then the trust line, once. Where the provider has a
   requirement below, one factual sentence appears on consent. Consent has
   Cancel and Continue; for setup entries (Slack and Zoom), Back also appears
   and returns to Setup. The only coral action is "Continue". No sentence
   restates the button, and the provider is named once as the site that
   receives the sign-in.

   Requirement notes on consent state one fact per provider:
   - **Microsoft Teams:** requires a work or school account, and some
     permissions also need an administrator's consent.
   - **Google Meet:** recording and transcript features require a Google
     Workspace edition or add-on that includes them.
   - **Loom:** signs in with Atlassian and requires a Loom workspace linked to
     an Atlassian site.
   - **Google Cloud:** the Cloud APIs and MCP servers used in the connecting
     Google Cloud project must be enabled before connecting.
   - **Zoom:** some Zoom actions require a paid plan or license.
   - **Slack:** connects as a workspace app, and a workspace admin may need to
     approve it.

3. **Waiting.** The sheet stays, the native shell hands the sign-in page to the
   system browser. The status line names the host ("The sign-in page should be
   open in your browser." / "Finish signing in at notion.so."). The address is
   shown below as selectable text with "Copy link", because the OS may not open
   it. "Open again" retries the same attempt; Cancel revokes it. The attempt and
   the loopback listener both end after five minutes. When the attempt has
   expired, "Open again" returns to the consent state with "The sign-in expired.
   Reconnect." rather than leaving a page that can no longer complete.
4. **Result.** The callback closes the sheet, and success focuses the new tile
   with the new account on the page. Signing in again replaces the saved account
   for that provider: the registry holds one connector per provider, so keeping
   the older token would only add a second row with no way to tell it apart.
   Cancellation returns to the page with no message. A failure returns to the
   sheet with one sentence naming the next action, never an error code; this
   includes a callback whose exchange or store did not complete. A connected
   attempt is never offered as expired: only an attempt the callback did not
   consume can time out.

An API-key provider (GitHub) shows one token field instead of a browser round
trip. The refusal sentence is fixed: "GitHub refused that token. Check it and
try again."

## Trust copy

Connectors run on this device. Tokens sit in the system keychain and are never
sent to a Cottage service. Say so once per state, in the connect sheet, at small
size:

"Cottage connects from this device. Your sign-in stays in the system keychain
and is not sent to our servers."

Do not add a per-tile badge, chip, or shield. The chat already carries the
connection seal; repeating it on every tile makes it invisible.

## In chat

A connector call is one row in the existing tool trace:

- Provider and action, in words: "Notion · search pages".
- Status: the existing four states.
- Result: a size line ("3 results, 1.2 KB") and an expand affordance. The payload
  is shown from the live turn and is **not** written to history.

Arguments are summarised, never printed. A write action asks for confirmation
first, in the existing confirmation card, naming the provider and the action.

After the turn ends the row keeps provider, action, status, size, and duration,
and loses the payload. History must never hold a mail body, a file, or a page.

## Failure states, and what each says

| State                                 | Tile               | Sheet                                                                      |
| ------------------------------------- | ------------------ | -------------------------------------------------------------------------- |
| Token expired                         | "Reconnect needed" | "Reconnect"                                                                |
| Revoked at provider                   | "Reconnect needed" | "Reconnect"                                                                |
| Scope changed                         | "Reconnect needed" | "Review access"                                                            |
| Not supported in this build           | not shown          | none                                                                       |
| Missing build credentials             | not shown          | none; no connect attempt                                                   |
| Missing Slack or Zoom app credentials | unchanged          | "Add this app's client ID and secret to connect."                          |
| Local callback port in use            | unchanged          | "The local sign-in port is in use. Close the other sign-in and try again." |
| Provider outage                       | unchanged          | "The provider is not responding. Try again."                               |
| Device offline                        | unchanged          | "No connection. The call was not sent."                                    |

## What this surface must not become

- A logo wall or app-store browse frame. The marks identify a provider; they do
  not sell it.
- A per-action switch list for a provider whose OAuth grant is all-or-nothing.
- A second place to see the same connection state as Settings → Permissions.
- A place that stores what the agent read.
