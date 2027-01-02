# Device Link Role-Locked Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lock linking roles so the new device always presents and the current device always joins, for every phone/desktop combination.

**Architecture:** Keep the v2 pairing protocol and relay unchanged. Make role-driven decisions pure in `pairing.ts`, render only the role's allowed panel in each screen, and auto-submit a complete typed code.

**Tech Stack:** React 19, TypeScript, Bun tests, react-test-renderer, Tailwind tokens, Storybook.

**Spec:** `docs/superpowers/specs/2027-01-02-device-link-role-locked-design.md`

## Global Constraints

- New device always presents; current device always joins. Peer class is never known.
- New device has zero mode switches. Current desktop has no QR presentation.
- Typed path keeps the five-word check; only the current device has "They match"; the new device shows the words and stores the verified secret automatically. QR path shows no words.
- Keep the scan warning "Only scan the QR code on your new device."
- Do not change protocol constants, relay, revocation, or expiry behavior.
- Keep existing screen structure, tokens, and components; no restyle.
- Finish with all repo checks green and 1280/390 light/dark visual checks.

## Review Focus

- A six-digit code arriving by paste calls `onCode` exactly once.
- Clearing or editing digits below six does not block a later submission.
- Hidden document still hides the presenter panel and requires Show QR code again.
- Current device with `scanCapable` true keeps the typed fallback; false offers no scan switch.
- M1App no longer passes or lets the new-device screen react to `linkScanCapable`.

---

### Task 1: Role-locked pairing rules

**Files:**
- Modify: `src/m1/link/pairing.ts:1-105`
- Test: `src/m1/link/pairing.test.ts`

**Interfaces:**
- Produces: `defaultPairMode(role, scanCapable)`, `pairSwitchOptions({ role, mode, scanCapable })`, `CODE_ALTERNATIVE_LABEL` in `pairing.ts`.

- [ ] **Step 1: Rewrite pairing tests for the approved table.** Assert new defaults/present for both scan values; existing defaults scan/type by capability; new has no switches; existing scan offers only `{ mode: "type", label: "Enter code instead" }`; existing type offers only scan when capable with `"Scan QR code instead"`; existing present has no switches; copy and constants stay pinned. Add `CODE_ALTERNATIVE_LABEL` expected `"Or type this code on your other device."`.
- [ ] **Step 2: Run `bun test src/m1/link/pairing.test.ts`** and watch it fail on old defaults/switches.
- [ ] **Step 3: Update `pairing.ts`** with role-locked logic, new switch labels, and `CODE_ALTERNATIVE_LABEL`; update the header comment; remove obsolete switch labels.
- [ ] **Step 4: Run `bun test src/m1/link/pairing.test.ts`** and expect PASS.

### Task 2: Presenter panel copy

**Files:**
- Modify: `src/m1/link/PresentCode.tsx`
- Test: `src/m1/link/PresentCode.test.tsx`

**Interfaces:**
- Consumes: `CODE_ALTERNATIVE_LABEL`.
- Produces: revealed presenter panel always labels the code as the alternative for the other device.

- [ ] **Step 1: Add failing test** that a revealed presenter panel with a code contains `CODE_ALTERNATIVE_LABEL`, QR, warning, code, and expiry; hidden/covered state still has Show QR code and no code.
- [ ] **Step 2: Run `bun test src/m1/link/PresentCode.test.tsx`** and watch it fail.
- [ ] **Step 3: Render the label under the formatted code** when the code exists.
- [ ] **Step 4: Run `bun test src/m1/link/PresentCode.test.tsx`** and expect PASS.

### Task 3: New-device screen always presents

**Files:**
- Modify: `src/m1/link/LinkDeviceScreen.tsx`
- Test: `src/m1/link/LinkDeviceScreen.test.tsx`

**Interfaces:**
- Removes: `LinkDeviceScreenProps.scanCapable`.
- Produces: new-device screen always starts `present`, renders only `PresentCode`, never `LookForCode`.

- [ ] **Step 1: Rewrite screen tests** so both previous scan and non-scan mounts show one QR, `PresentCode.revealed === true`, no Show QR before hiding, and no type/scan switch buttons. Remove the typed join and scan-join tests that belong to the current device; keep hide/re-reveal, typed words gate through host-controlled code, expiry, errors, recovery key, no secret leak tests where still applicable.
- [ ] **Step 2: Run `bun test src/m1/link/LinkDeviceScreen.test.tsx`** and watch role-lock assertions fail.
- [ ] **Step 3: Simplify `LinkDeviceScreen`**: remove `scanCapable`, `isScanCapableDevice`, `LookForCode`, mode switching; start `present`; always pass `role="new"`, no switches (`canSwitch={false}`, `switches={[]}`); keep PresentCode hide/reveal, words, expiry, errors.
- [ ] **Step 4: Run `bun test src/m1/link/LinkDeviceScreen.test.tsx`** and expect PASS.

### Task 4: Typed code auto-submit

**Files:**
- Modify: `src/m1/link/LookForCode.tsx`
- Test: `src/m1/link/LookForCode.test.tsx`

**Interfaces:**
- Produces: typing or pasting the sixth digit calls `onCode` once; no Continue button; form Enter submit remains guarded.

- [ ] **Step 1: Update tests** for no Continue button; entering 3 digits submits nothing; entering/pasting 6 calls `onCode("123456")` once; repeated change events at 6 digits do not call again; editing below 6 then completing again calls once; Enter does not duplicate an already automatic submission; existing spoken hint, focus, no-camera, switch and Cancel checks stay.
- [ ] **Step 2: Run `bun test src/m1/link/LookForCode.test.tsx`** and watch auto-submit tests fail.
- [ ] **Step 3: Implement a submitted ref/guard** on complete digits and form submit; remove Continue; add short visible helper that the code submits automatically or keep the accessible hint. Use `useEffect` or direct handler with normalized six digits and reset guard under six.
- [ ] **Step 4: Run `bun test src/m1/link/LookForCode.test.tsx`** and expect PASS.

### Task 5: Current-device screen joins only

**Files:**
- Modify: `src/m1/link/AddDeviceScreen.tsx`
- Test: `src/m1/link/AddDeviceScreen.test.tsx`

**Interfaces:**
- Consumes: role-locked `defaultPairMode`, `pairSwitchOptions`, auto-submit `LookForCode`.
- Produces: current device renders only `LookForCode`; scan defaults by capability; type default on desktop; switch from scan to type only; typed path words and send unchanged; revoke/focus/escape logic unchanged.

- [ ] **Step 1: Rewrite defaults/host-path tests** to remove present host tests and replace with role-locked joiner tests: scan-capable starts scanning with "Enter code instead"; desktop starts typing with no QR/no "Show QR code"/no scan button; scan-capable typed path offers "Scan QR code instead"; scanning joins and sends automatically no words; typed path joins on submit, shows five words, sends once on "They match"; retain failure, expiry, revoke, focus, escape, cancel tests adapted to join defaults. Fake relay must remain a real v2 scanner/presenter peer; typed path uses fake presenter join.
- [ ] **Step 2: Run `bun test src/m1/link/AddDeviceScreen.test.tsx`** and watch fail.
- [ ] **Step 3: Simplify `AddDeviceScreen`** to join only: remove `PresentCode`, present steps, mode present panel, and related state. `LookForCode` uses `scan={mode === "scan"}`. Start role default, switches from role-locked helper. Keep verifier, send, revoke, focus trap, expiry/errors.
- [ ] **Step 4: Run `bun test src/m1/link/AddDeviceScreen.test.tsx`** and expect PASS.

### Task 6: App handoff, stories, docs, UI proof

**Files:**
- Modify: `src/m1/M1App.tsx:5446-5450`
- Modify: `src/m1/M1App.test.tsx` (helpers and link flow tests around lines 595, 3280-3830, 6290-6330)
- Modify: `src/m1/link/LinkScreens.stories.tsx`
- Modify: `docs/m1.md`, `docs/device-link-proof.md` if present in repo
- Test: all existing affected suites

**Interfaces:**
- Consumes: `LinkDeviceScreen` without `scanCapable`; `AddDeviceScreen` keeps `scanCapable`.

- [ ] **Step 1: Update M1App tests** so new-device tests expect immediate QR without clicking Show QR; replace the seam test with new-device always presenting for both true and false while current-device seam still chooses scan/type; update `enterLinkCode` to remove Show/Type switch click and submit by filling six digits (drop form submit or keep guarded). Update approving-present tests to desktop type flow, no Show QR click. Keep all assertions on words, secret, registration, revoke, failure.
- [ ] **Step 2: Run `bun test src/m1/M1App.test.tsx`** and watch fail.
- [ ] **Step 3: Remove `scanCapable` from LinkDeviceScreen usage in M1App**; leave AddDevice usage.
- [ ] **Step 4: Update LinkScreens.stories.tsx** remove scanCapable from LinkDeviceScreen, delete obsolete QR-reveal clicking play and current-device present story, adjust story names/switches for join-only current device.
- [ ] **Step 5: Update docs** describing role-locked flow and combinations; remove outdated instructions.
- [ ] **Step 6: Run `bun test src/m1/M1App.test.tsx`** and expect PASS.
- [ ] **Step 7: Run full checks** from AGENTS.md: `bun run check-boundaries`, `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build`, `bun run build-storybook`, `bun run ui:check`, `bun run ui:contrast`, `bun run ui:refs`, `bun run ui:hit`, `bun run lint`, `bun run format:check` (verify actual script names in package.json).
- [ ] **Step 8: Verify screens visually** at 1280 and 390 in light and dark via dev server/browser for new-device present and current-device scan/type.
- [ ] **Step 9: Commit and open PR** on `feat/device-link-role-locked`, summary and test evidence, no secrets.
