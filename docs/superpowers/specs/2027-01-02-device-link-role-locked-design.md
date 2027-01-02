# Device link role-locked design

## Intent

Make linking a second device obvious for every device combination (phone or
desktop on either side) without adding backend work or changing the pairing
protocol.

## Problem

Both link screens default from each device's own scan capability and offer
show/scan/type switches. Desktop-to-desktop deadlocks until one side discovers
"Type the code instead"; two phones can both open the camera. The user must
decide who shows and who joins.

## Rule

Lock the roles. The new device always presents. The current device always
joins.

- New device: phone or desktop, shows the QR and six-digit code immediately.
  No mode switches.
- Current device on a phone or tablet: opens the scanner. "Enter code instead"
  is the only fallback.
- Current device on a desktop: opens the six-digit input. No QR, no "show QR"
  button. "Scan QR code instead" appears only when the device can scan.
- Typed path: six digits submit automatically when complete. Both screens show
  the same five words for comparison. Only the current device has **They
  match**; it must be pressed before the Account Secret is released. The new
  device shows the words while waiting, then stores the verified secret
  automatically when it arrives, with no second button.
- QR path: unchanged; no words.

## Combinations

| Current device | New device | Flow |
|---|---|---|
| Phone | Phone | New phone shows QR; current phone scans |
| Phone | Desktop | New desktop shows QR; current phone scans |
| Desktop | Phone | New phone shows QR + code; current desktop types code |
| Desktop | Desktop | New desktop shows code; current desktop types code |

## Non-goals

- No relay-backed device discovery or presence list.
- No protocol, relay, credential, revocation, or expiry changes.
- No change to the typed-path five-word security check.

## Constraints

- Keep `pairInstructions` as the single source of screen copy.
- Keep the current-device scan warning ("Only scan the QR code on your new
  device.") because scanning a foreign QR can hand over the Account Secret.
- Follow `DESIGN.md`; reuse existing `M1Button`, `PresentCode`, `LookForCode`.

## Files

- `src/m1/link/pairing.ts`: role-locked defaults, copy, and switches.
- `src/m1/link/LinkDeviceScreen.tsx`: always presents; remove camera path;
  auto-store the typed secret after showing the words.
- `src/m1/link/AddDeviceScreen.tsx`: joins by scan or code; remove QR path.
- `src/m1/link/LookForCode.tsx`: auto-submit a complete six-digit code.
- `src/m1/link/PresentCode.tsx`: label the code as the alternative for the
  other device.
- `src/m1/M1App.tsx`: stop passing the scan seam to the new-device screen.
- Stories and tests covering the link screens and app handoff.
