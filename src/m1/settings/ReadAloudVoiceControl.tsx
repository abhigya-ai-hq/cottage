/**
 * The read-aloud voice picker.
 *
 * The desktop engine ships a finite, named list of Kokoro presets, compiled into
 * the shell. This control chooses among them, and it also offers the cloud
 * voice, which is the same reply spoken by the sealed model service instead.
 * The platform's own voices are a separate list that this build does not rank in
 * this row, so the platform engine appears as one entry — `Device voice` — that
 * pins the engine rather than a list of voices to choose from.
 *
 * The row is present on every shell that can speak by any path, and it names the
 * voice that will actually read. A desktop with a working bundle offers the eight
 * presets, `Device voice` and the cloud voice. A phone whose service is reachable
 * has one voice and no choice to make, so the row names `Sealed service`. A
 * phone that cannot reach the service, the browser, and iOS name `Device voice`,
 * because that is what reads there. Only a shell with no voice at all shows no
 * row.
 *
 * The cloud voice is the one off-device path: the reply text goes to the sealed
 * service to be synthesised, exactly as it already goes there to be inferred.
 * The bundled voice stays selectable and is what a sentence falls back to when
 * the cloud request fails, so choosing cloud does not take the bundle away.
 *
 * The stored value is a preset name rather than an index: the index is a fact
 * about the shipped `voices.bin`, and a name survives a release that reorders
 * it. A stored name this build no longer ships reads as the default, and the
 * row says which name went missing instead of silently speaking a different
 * voice. When the bundled engine itself cannot speak, a stored choice still
 * surfaces once, with the reason, rather than disappearing without a word.
 */

import { useState } from "react";
import { readPreferences, writePreferences, type M1PreferenceStorage } from "@/m1/preferences";
import { useReadAloud, type ReadAloudEngine } from "@/m1/voice";
import { bundledVoiceLabel } from "@/m1/voice/bundledSpeaker";
import { SettingRow } from "@/m1/settings/settingsChrome";
import { VOICE_PLAN_HINT } from "@/m1/plan/modelPolicy";

const VOICE_SELECT_ID = "m1-settings-bundled-voice";
const VOICE_NOTE_ID = "m1-settings-bundled-voice-note";

/** The select's value for the cloud voice: a sentinel, never a preset index. */
const CLOUD_VALUE = "cloud";

/**
 * The select's value for the platform engine: the device's own voices, which
 * this build does not rank in this row. It pins the engine, not a voice.
 */
const PLATFORM_VALUE = "device";

/** No presets at all, shared so an unchanged row keeps one identity. */
const NO_PRESETS: readonly { readonly index: number; readonly name: string }[] = Object.freeze([]);

type VoiceNotice = "idle" | "saved" | "failed";

/** The reader-facing sentence for a build's refusal code. */
function unavailableReason(code: string | null): string {
  switch (code) {
    case "model-missing":
      return "the voice model is not in this version";
    case "model-invalid":
      return "the voice model failed its check";
    case "runtime-missing":
      return "the speech runtime is unavailable";
    case "no-output-device":
      return "there is no audio output";
    case null:
      return "the on-device voice is unavailable";
    default:
      return "the on-device voice refused to start";
  }
}

export interface ReadAloudVoiceControlProps {
  /** Test seam: the engine to bind. Production uses the page-wide one. */
  readonly engine?: ReadAloudEngine;
  /** Test seam: where the choice is kept. Production uses the local store. */
  readonly storage?: M1PreferenceStorage | null;
  /** Plan/loading lock: cloud voice selection is blocked and explained with a Pro hint. */
  readonly voiceLocked?: boolean;
  /** Pro plan hint shown while voice access is locked. */
  readonly voiceLockedHint?: string | null;
}

export function ReadAloudVoiceControl({
  engine,
  storage,
  voiceLocked = false,
  voiceLockedHint = VOICE_PLAN_HINT
}: ReadAloudVoiceControlProps = {}) {
  const readAloud = useReadAloud(engine);
  const [notice, setNotice] = useState<VoiceNotice>("idle");

  const voices = readAloud.bundledVoices;
  const bundled = readAloud.bundled;
  // The raw stored value, for the two cases the snapshot does not carry: a
  // choice that cannot be in effect because this build cannot speak at all, and
  // the name to explain when the bundle refuses.
  const storedName = readPreferences(storage).readAloudBundledVoice?.trim() || null;

  // The presets this row can actually speak with. A build whose bundle refuses
  // lists none, whatever table its shell reported: a preset that cannot be
  // spoken is not a choice, it is a sentence about a voice the reply will never
  // use.
  const presets = bundled.available === true ? voices : NO_PRESETS;
  // The sealed service, when this shell says it is what speaks: a phone publishes
  // it as the app's own voice while the service is reachable on an English page.
  const serviceVoice = readAloud.voices.some((voice) => voice.appVoice === true);
  // The platform's own voice. Every shell that can speak has one: the webview's
  // synthesiser, iOS's, Android's `TextToSpeech`, the desktop's installed voices.
  // It is what reads when the bundle refuses, when the service is unreachable,
  // and on a page the bundled English voice cannot read.
  const deviceVoice = readAloud.voices.some(
    (voice) => voice.appVoice !== true && voice.localService === true
  );
  // A shell that can speak by any path gets a row: the voice it will use is
  // always nameable, so hiding the row would hide a voice that exists. Only a
  // shell with no voice at all — no bundle, no service, no platform voice — has
  // nothing to say.
  if (!bundled.supported && !serviceVoice && !deviceVoice) return null;
  // A build that carries the bundle has not answered yet. The row appears with
  // the answer, so it never names one voice for a moment and then reorders
  // itself under the reader's finger.
  if (bundled.supported && bundled.available === null) return null;

  // With no bundle to choose from, the shell has one voice and the row names it
  // instead of offering a select between spellings of it. The phone's is the
  // sealed service, whose sentence says the reply text leaves the device; every
  // other shell's is the platform's own.
  if (presets.length === 0 && !bundled.supported) {
    const sentence = voiceLocked
      ? (voiceLockedHint ?? VOICE_PLAN_HINT)
      : serviceVoice
        ? storedName !== null
          ? `${bundledVoiceLabel(storedName)} is a desktop voice, so replies use the cloud voice.`
          : "Spoken by the cloud voice: the reply text is sent off this device."
        : storedName !== null
          ? `${bundledVoiceLabel(storedName)} is a desktop voice, so replies use this device's voice.`
          : "Replies use this device's own voice.";
    return (
      <SettingRow
        label="Voice"
        labelId="m1-settings-bundled-voice-label"
        hint={
          <span
            id={VOICE_NOTE_ID}
            aria-live="polite"
            data-testid="m1-settings-bundled-voice-status"
          >
            {sentence}
          </span>
        }
      >
        <span className="truncate text-m1-sm text-m1-ink-2">
          {serviceVoice ? "Cloud voice" : "Device voice"}
        </span>
      </SettingRow>
    );
  }

  const current = readAloud.bundledSpeaker ?? readAloud.bundledDefaultSpeaker;
  const defaultName = voices.find((voice) => voice.index === readAloud.bundledDefaultSpeaker)?.name;
  const stale = readAloud.bundledStale;
  // A stored preset on a build whose bundle refuses is explained rather than
  // hidden. It is explained only while it is the voice that would otherwise
  // speak: with the cloud voice chosen, the note would name the wrong one.
  const refused = bundled.available === false && storedName !== null;
  // The row is derived from the engine that will speak this reply, never from
  // what is stored: a non-English page, a reply in another script, or a stored
  // pin this build cannot honour all change the engine without touching the
  // stored name, and the select must not name a voice that will not read.
  const cloud = readAloud.engine === "cloud" && !voiceLocked;
  const platform = readAloud.engine === "platform";
  const copy = voiceLocked
    ? (voiceLockedHint ?? VOICE_PLAN_HINT)
    : notice === "failed"
      ? "Couldn't save on this device, so this voice lasts until you close the app."
      : notice === "saved"
        ? "Saved."
        : cloud
          ? presets.length === 0
            ? "Spoken by the cloud voice: the reply text is sent off this device."
            : "Spoken by the cloud voice: the reply text is sent off this device. The on-device voice takes over if it can't be reached."
          : platform
            ? "Replies use this device's own voice. Choosing a preset or the cloud voice stores that choice."
            : stale !== null
              ? `${bundledVoiceLabel(stale)} isn't in this version, so replies use the default voice.`
              : presets.length === 0
                ? "Replies use this device's own voice. The cloud voice sends the reply text off this device."
                : "";

  function save(next: ReturnType<typeof readPreferences>): void {
    setNotice(writePreferences(next, storage) ? "saved" : "failed");
  }

  function choose(index: number): void {
    const voice = presets.find((entry) => entry.index === index);
    if (voice === undefined) return;

    // The default voice is the absence of a choice, so choosing it stores
    // nothing. That keeps the record the same as one written before the picker
    // existed.
    const next = index === readAloud.bundledDefaultSpeaker ? null : voice.name;
    readAloud.chooseEngine("bundled");
    readAloud.chooseBundledVoice(next);
    save({ ...readPreferences(storage), readAloudEngine: "bundled", readAloudBundledVoice: next });
  }

  function chooseCloud(): void {
    if (voiceLocked) return;
    // The bundled name is left as it is: it is the voice a sentence falls back
    // to, and switching engines is not a reason to forget it.
    readAloud.chooseEngine("cloud");
    save({ ...readPreferences(storage), readAloudEngine: "cloud" });
  }

  function choosePlatform(): void {
    // The stored bundled name is kept for the same reason: a build whose bundle
    // can speak again should read with the voice the reader picked, and pinning
    // the device's voice is a choice about the engine, not about that name.
    readAloud.chooseEngine("platform");
    save({ ...readPreferences(storage), readAloudEngine: "platform" });
  }

  return (
    <SettingRow
      label="Voice"
      labelId="m1-settings-bundled-voice-label"
      hint={
        <span id={VOICE_NOTE_ID} aria-live="polite" data-testid="m1-settings-bundled-voice-status">
          {refused && !cloud && !voiceLocked
            ? `Not in use: ${unavailableReason(bundled.reason)}, so replies use the platform voice.`
            : copy}
        </span>
      }
    >
      <select
        id={VOICE_SELECT_ID}
        data-testid="m1-settings-bundled-voice"
        aria-labelledby="m1-settings-bundled-voice-label"
        aria-describedby={VOICE_NOTE_ID}
        data-voice-locked={voiceLocked ? "true" : undefined}
        value={
          cloud ? CLOUD_VALUE : platform || presets.length === 0 ? PLATFORM_VALUE : String(current)
        }
        onChange={(event) => {
          if (event.target.value === CLOUD_VALUE) {
            chooseCloud();
            return;
          }
          if (event.target.value === PLATFORM_VALUE) {
            choosePlatform();
            return;
          }
          choose(Number(event.target.value));
        }}
        className="m1-field-input h-8 w-full min-w-0 cursor-pointer truncate [@media(hover:none)]:h-11"
      >
        {presets.map((voice) => (
          <option key={voice.index} value={voice.index}>
            {voice.name === defaultName
              ? `${bundledVoiceLabel(voice.name)} (default)`
              : bundledVoiceLabel(voice.name)}
          </option>
        ))}
        {/* The device's voice is an engine of its own, so it is offered beside
            the presets and the cloud voice and stays reachable from either: a
            select whose only entry is the current one is a door that locks
            behind the reader. */}
        <option value={PLATFORM_VALUE}>Device voice</option>
        <option
          value={CLOUD_VALUE}
          disabled={voiceLocked}
          data-testid="m1-settings-cloud-voice-option"
        >
          Cloud voice
        </option>
      </select>
    </SettingRow>
  );
}
