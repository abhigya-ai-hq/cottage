/**
 * Which bundled voice speaks, in one place.
 *
 * The choice is a stored preset name, and two surfaces hand that choice to the
 * shell: read-aloud and the hands-free reply. They resolve it here so one path
 * cannot drift into speaking the default voice while the other honours the
 * choice. The rule is the same for both: a name the reported table still ships
 * selects its index; an absent name, a table that has not arrived, or no choice
 * at all asks for nothing and leaves the shell on its default.
 *
 * A name that is not in the table is deliberately not an error. The index is a
 * fact about the shipped `voices.bin` while the name survives a release that
 * reorders it, so a name from an older build costs the choice, not the voice.
 * The picker surfaces that fallback instead of hiding it.
 */

import type { SpeechOutput, SpeechSpeakOptions, SpeechVoice } from "@/ports/speech";
import { readPreferences } from "../preferences";

/** The stored bundled voice name, trimmed, or `null` for the default. */
export function storedBundledVoice(): string | null {
  return readPreferences().readAloudBundledVoice?.trim() || null;
}

/**
 * The human label for a preset name, as the picker shows it.
 *
 * The stored value stays the stable preset name (`af_heart`); only the label is
 * friendly, so a preference survives a release that renames nothing but the
 * menu. The eight curated presets are named here, and any other well-formed
 * Kokoro name (`af_…`, `bm_…`) is title-cased from its suffix. A name that does
 * not fit that shape — a stale or hand-edited value — is shown as it is, so a
 * diagnostic string is never mangled into a plausible voice.
 */
const VOICE_LABELS: Record<string, string> = {
  af_heart: "Heart",
  af_bella: "Bella",
  af_nova: "Nova",
  af_sarah: "Sarah",
  am_michael: "Michael",
  am_fenrir: "Fenrir",
  bm_george: "George",
  bf_emma: "Emma"
};

export function bundledVoiceLabel(name: string): string {
  const curated = VOICE_LABELS[name];
  if (curated !== undefined) return curated;
  const suffix = /^[a-z]{2}_([a-z]+)$/.exec(name)?.[1];
  return suffix === undefined ? name : suffix.charAt(0).toUpperCase() + suffix.slice(1);
}

/**
 * The index a stored name selects in a reported table, or `null` when there is
 * no choice, no table, or no entry by that name.
 */
export function bundledSpeakerIndex(
  voices: readonly SpeechVoice[] | undefined,
  stored: string | null
): number | null {
  if (stored === null || voices === undefined) return null;
  return voices.find((voice) => voice.name === stored)?.index ?? null;
}

/** The options one bundled call carries for a stored name and a table. */
export function bundledSpeakOptions(
  voices: readonly SpeechVoice[] | undefined,
  stored: string | null
): SpeechSpeakOptions {
  const speaker = bundledSpeakerIndex(voices, stored);
  return speaker === null ? {} : { speaker };
}

/**
 * How long a table-less answer is trusted before the port is asked again.
 *
 * The loop asks for this table before it speaks, and the bundled probe runs on
 * a bound of two seconds (read-aloud's own engine wait). An answer that
 * arrived inside that window with no table is the port's fallback, not a fact
 * about the build: the bundle may still be hashing its files. Waiting a second
 * before asking again keeps that cold start from costing the reader their
 * chosen voice.
 */
const RETRY_MS = 1_000;

/**
 * A port's bundled call options, resolved from its own reported table.
 *
 * The table is a fact about the build, so once it is reported it is kept: the
 * voices ship inside the app, and re-probing before every sentence would only
 * add a round trip to each reply. A refusal from a build with no bundle is just
 * as final; with no table to resolve a name against, nothing is left to ask.
 * An *available* answer that reported no table is not final: it is the port's
 * platform fallback while the bundle's own probe may still be running — the
 * cold start, where the port answers as the platform voice before
 * `speech_available` has landed. That case is asked again after
 * {@link RETRY_MS}, so a stored voice the reader chose is honoured on a later
 * call instead of resolving to nothing for the rest of the mode.
 *
 * The stored name is read on every call, because a reader can change the choice
 * while the mode that speaks is still running. A probe that cannot answer leaves
 * the default in place rather than failing the reply.
 */
export function createBundledSpeakerOptions(
  readPort: () => SpeechOutput,
  readName: () => string | null = storedBundledVoice,
  now: () => number = () => Date.now()
): () => Promise<SpeechSpeakOptions> {
  /** The table once it has been reported; `undefined` before that. */
  let table: readonly SpeechVoice[] | undefined;
  /** Whether the port's answer is final: a table, or a build with no bundle. */
  let settled = false;
  /** When the last probe started, for the retry window. */
  let askedAt = Number.NEGATIVE_INFINITY;
  /** The probe in flight, so the batches of one reply ask once. */
  let asking: Promise<readonly SpeechVoice[] | undefined> | null = null;

  const ask = (): Promise<readonly SpeechVoice[] | undefined> => {
    const probe = (async () => {
      try {
        const answer = await readPort().availability();
        table = answer.available ? answer.voices : undefined;
        // An available answer with no list is provisional: it is the platform
        // fallback of a probe that has not landed. A refusal is final, and a
        // reported table is the build's.
        settled = answer.available ? answer.voices !== undefined : true;
      } catch {
        table = undefined;
      }
      return table;
    })();
    const tracking = probe.then(
      (value) => {
        asking = null;
        return value;
      },
      () => {
        asking = null;
        return undefined;
      }
    );
    asking = tracking;
    return tracking;
  };

  const voices = (): Promise<readonly SpeechVoice[] | undefined> => {
    if (settled) return Promise.resolve(table);
    if (asking !== null) return asking;
    if (now() - askedAt < RETRY_MS) return Promise.resolve(table);
    askedAt = now();
    return ask();
  };

  return async () => bundledSpeakOptions(await voices(), readName());
}
