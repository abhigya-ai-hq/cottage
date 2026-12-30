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

Catalog categories read in one fixed order: **Productivity**, **Teams**,
**Business**, **Developer**. A category keeps the catalog's own order and is
omitted when empty. A provider that is already connected appears in Connected
and is not offered a second time in the catalog.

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

States are written, never a pill: `Connected`, `Reconnect needed`, `Not available
on this build`. A state must be readable without hovering, and `Reconnect needed`
is the one state that takes the warning ink. A tile with no action is a plain
face — no focus, no hover, no pointer. A saved account tile has no hover or
pointer except on its `Disconnect` control.

`Connect` is a plus, not a word: the icon is decorative and the control keeps the
word for assistive technology. `Disconnect` stays text because it acts directly
on the saved account rather than opening a flow. It is the only control on a
saved account tile; choosing the tile elsewhere does nothing.

The grid is one column at 390 px, two from 700 px, three from 1100 px, with the
16 px item gap. Tiles share one height so the mark, the name and the action line
align across a row, and a long name truncates with the full name as its title.

Two entries need a user-supplied address (Vana, Home Assistant). This build
cannot start them, so the catalog command leaves them out and the picker never
draws a tile for one: a Connect that cannot finish is not a control. `Not
available on this build` stays the state of a saved account whose provider this
build cannot refresh.

## Provider marks

Each tile carries the provider's mark in a 44 px housing. Marks are drawn from
`currentColor`, 24 px inside the housing, and carry the brand's own colour where
the brand publishes one.

- The paths come from **Simple Icons** (CC0-1.0), a build dependency recorded in
  `THIRD_PARTY_NOTICES.md`. No raster logos are bundled and no logo is scraped.
- A mark is drawn in the brand's published hex. A near-black mark (Notion,
  GitHub, Vercel) is drawn in the surrounding ink instead, so it stays visible in
  dark. Simple Icons publishes one path, so a mark is one flat colour: Gmail is
  red, never four-colour.
- The map is explicit, id → icon, for the 30 catalog ids. Twenty-six have a
  published mark: Airtable, Atlassian, ClickUp, Cloudflare, Dropbox, Evernote,
  Gmail, GitHub, GitLab, Google Docs, Google Drive, Home Assistant, Intercom,
  Linear, Miro, Notion, PayPal, Sentry, Square, Stripe, Supabase, Todoist,
  Vercel, Wix, WordPress, Zapier.
- `monday`, `privacy`, `vana` and `ynab` publish no mark in Simple Icons, and an
  unknown id has none by definition. Those tiles use a monogram: the provider's
  initial in the housing, at the micro step, uppercase.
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

One sheet, three states. It opens from the tile that was chosen.

1. **Consent.** The provider mark and name head the body. Then one sentence
   naming what the agent can reach, built from the catalog summary: "The agent
   can use Notion for workspace pages, databases, and search." Then one line
   naming where the sign-in happens: "Sign-in happens in your browser on
   Notion's site." Then the trust line, once. The only coral action is
   "Continue". No sentence restates the button, and the provider is named once
   as the site that receives the sign-in.
2. **Waiting.** The sheet stays, the native shell hands the sign-in page to the
   system browser. The status line names the host ("The sign-in page should be
   open in your browser." / "Finish signing in at notion.so."). The address is
   shown below as selectable text with "Copy link", because the OS may not open
   it. "Open again" retries the same attempt; Cancel revokes it. The attempt and
   the loopback listener both end after five minutes. When the attempt has
   expired, "Open again" returns to the consent state with "The sign-in expired.
   Reconnect." rather than leaving a page that can no longer complete.
3. **Result.** The callback closes the sheet, and success focuses the new tile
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
connection seal; repeating it twenty-seven times makes it invisible.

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

| State                       | Tile                          | Sheet                                        |
| --------------------------- | ----------------------------- | -------------------------------------------- |
| Token expired               | "Reconnect needed"            | "Reconnect"                                  |
| Revoked at provider         | "Reconnect needed"            | "Reconnect"                                  |
| Scope changed               | "Reconnect needed"            | "Review access"                              |
| Not supported in this build | "Not available on this build" | none                                         |
| Provider outage             | unchanged                     | "The provider is not responding. Try again." |
| Device offline              | unchanged                     | "No connection. The call was not sent."      |

## What this surface must not become

- A logo wall or app-store browse frame. The marks identify a provider; they do
  not sell it.
- A per-action switch list for a provider whose OAuth grant is all-or-nothing.
- A second place to see the same connection state as Settings → Permissions.
- A place that stores what the agent read.
