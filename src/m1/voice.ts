/**
 * Reading a reply aloud, on this device.
 *
 * ## What this is
 *
 * A reply is Markdown. {@link readableSpeech} reduces it to the prose a person
 * would read out — code fences dropped, links read as their text, headings and
 * list markers removed — and {@link speechSegments} cuts that prose into
 * utterances the platform can speak one after another. {@link createReadAloud}
 * is the engine that drives them, and {@link useReadAloud} binds it to React.
 *
 * ## Privacy
 *
 * This module never contacts a service. On desktop, read-aloud prefers the
 * bundled engine: a model that ships inside the signed bundle and is checked
 * against its hash before it loads, so the audio is produced on this device.
 * Every other reply — and every build without that engine — goes through the
 * platform's own speech synthesiser (`speechSynthesis`, or Android's native
 * engine), and uses a voice **only** when the platform reports that voice as
 * `localService`. That is the gate: replies are confidential, and a voice that
 * is not local could ship the reply text to whoever runs it. The gate admits one
 * voice without that report: the app's own, whose text goes to the sealed model
 * service on Android and which the gate marks `appVoice`.
 *
 * The platform gate is checked on every utterance, not once at startup. A
 * platform that offers nothing but non-local voices reads nothing aloud and says
 * so ({@link readAloudAnnouncement}); it does not fall back to the default
 * voice, because the default voice is exactly how the text could leave the
 * device.
 *
 * This module is the client's only read-aloud. A reply is spoken by the bundled
 * engine, by the sealed service when the reader chooses the cloud voice, or by
 * a voice the platform reports as local. The cloud voice is the one path where
 * the audio is produced off-device, and the reply text has already left the
 * device to be inferred: the answer came back from that service through this
 * proxy. What is new is the audio coming back, not the words going out. The
 * bundled voice stays the fallback under every cloud sentence, and stays
 * selectable.
 *
 * ## Which engine
 *
 * `automatic` prefers the bundled engine when this build reports it available,
 * the page's language is English (the bundle's only text front end is
 * `lexicon-us-en`), and the reply's text is in a script that front end can read.
 * Every other reply uses the platform path with the local-voice gate unchanged.
 * `cloud` is a choice of its own and is never re-routed: it speaks whatever the
 * page says, and the build behind the port decides per sentence whether the
 * service or the bundle produces the audio. The choice is made once per reply,
 * so a reply never changes voice between sentences.
 *
 * A reader may pin `bundled` or `platform`
 * ({@link ReadAloudEngine.setPreferredEngine}). A pin the build can honour wins.
 * A pinned `bundled` on a build without the engine reads as `automatic` and the
 * control says why rather than pretending; the English-page and script
 * boundaries are separate and absolute, so a page in another language, or a
 * reply the English lexicon cannot pronounce, is read by the platform voice
 * whichever pin is stored.
 *
 * ## Which voice
 *
 * The platform lists its voices in no useful order — on macOS the first local
 * `en-US` voice is usually Albert, and the novelty voices (Bells, Zarvox,
 * Whisper) sit in the same list as the good ones. Choosing the first match
 * therefore reads replies in one of the worst voices on the device. The
 * automatic choice instead ranks local voices by quality
 * ({@link rankReadAloudVoices}): a premium or enhanced voice first, then a
 * known natural voice for the language, then the system default, and the
 * novelty voices last. A reader who wants a specific voice can store its name
 * ({@link ReadAloudEngine.setPreferredVoice}); that choice wins whenever the
 * platform still offers it. It applies to the platform engine only.
 *
 * ## State
 *
 * One document has one speech queue, so there is one engine: a second reply
 * cannot start reading while the first is speaking, and a send takes
 * precedence. `M1Composer` stops read-aloud before it hands a message off, so
 * typing and listening never overlap.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createSpeechOutput } from "@/adapters/native/speech";
import type { SpeechOutput, SpeechVoice } from "@/ports/speech";
import { supportsBundledSpeech } from "@/utils/platform";
import { isReadAloudEngine, readPreferences, type M1ReadAloudEngine } from "./preferences";
import { M1_PROXY_URL } from "./config";
import { nativeTtsSynth } from "./nativeTts";
import { createWordClock } from "./spoken/clock";
import { spokenHighlight, wordsBeforeSegment } from "./spoken/highlight";
import {
  bundledSpeakOptions,
  bundledSpeakerIndex,
  storedBundledVoice
} from "./voice/bundledSpeaker";

/** Why read-aloud is or is not offered, as the control needs to say it. */
export type ReadAloudAvailability = "available" | "pending" | "no-local-voice" | "unsupported";

/** Whether the engine is speaking right now. */
export type ReadAloudState = "idle" | "speaking";

/**
 * The last thing that happened, for the live region. Separate from
 * {@link ReadAloudState} because "stopped" and "nothing to read" both end in
 * `idle` and only the announcement can tell them apart.
 */
export type ReadAloudStatus =
  | "idle"
  | "started"
  | "stopped"
  | "failed"
  | "empty"
  | "plan-required"
  | "entitlement"
  | "unavailable";

/** The stored engine choice, as `preferences.ts` keeps it. */
export type ReadAloudEngineChoice = M1ReadAloudEngine;

/** The engine that can speak a reply. */
export type ReadAloudVoiceEngine = "bundled" | "platform" | "cloud";

/** Whether this build ships the bundled engine, and what it reports. */
export interface ReadAloudBundledState {
  /** This build includes the bundled engine at all. */
  readonly supported: boolean;
  /** It can speak now; `null` until the build has answered. */
  readonly available: boolean | null;
  /** The build's code for why it cannot speak, or `null`. */
  readonly reason: string | null;
}

/** The engine a reply uses, and the choice it was read from. */
export interface ReadAloudEngineSelection {
  /** The choice in effect. An unhonourable pin reads as `automatic` here. */
  readonly choice: ReadAloudEngineChoice;
  /** The stored pin this build cannot honour, or `null`. */
  readonly pinned: ReadAloudEngineChoice | null;
  /** The engine a reply is read with. */
  readonly engine: ReadAloudVoiceEngine;
}

/**
 * The one language the bundled voice reads. Kokoro's model is multilingual, but
 * the bundle carries a single text front end, `lexicon-us-en.txt`, so what ships
 * is an English voice. Every other page language goes to the platform engine
 * rather than through an English lexicon.
 */
export const BUNDLED_READ_ALOUD_LANGUAGE = "en";

/** The slice of `SpeechSynthesisVoice` this module reads. */
export interface ReadAloudVoiceLike {
  readonly name: string;
  readonly lang: string;
  /**
   * The platform reports this voice as local. It is a self-report: this client
   * can read the flag but cannot verify where the audio is synthesised.
   */
  readonly localService: boolean;
  /**
   * The app's own transport produces the voice, and every sentence goes to the
   * sealed model service. It is not a platform self-report, so `localService`
   * does not describe it; the gate admits it because the reply already travelled
   * to that service to be inferred.
   */
  readonly appVoice?: boolean;
  readonly default?: boolean;
}

/** The slice of `SpeechSynthesisUtterance` this module drives. */
export interface ReadAloudUtteranceLike {
  text: string;
  lang: string;
  voice: ReadAloudVoiceLike | null;
  rate: number;
  onstart?: (() => void) | null;
  onboundary?: ((event: { readonly charIndex: number }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { readonly error?: string }) => void) | null;
}

/**
 * The subset of `SpeechSynthesis` the engine needs. A port rather than the
 * global so a test can stand in for a platform, and so a platform that has no
 * synthesiser is an ordinary `null` instead of a feature check at every call.
 */
export interface ReadAloudSynth {
  createUtterance(text: string): ReadAloudUtteranceLike;
  speak(utterance: ReadAloudUtteranceLike): void;
  cancel(): void;
  getVoices(): readonly ReadAloudVoiceLike[];
  /**
   * Present when the platform announces voice changes. Browsers populate their
   * voice list asynchronously, so the first `getVoices()` of a page's life is
   * often empty even though voices exist.
   */
  onVoicesChanged?(listener: () => void): () => void;
  /**
   * Speaks a whole reply's utterances as one job, in order. Present on the
   * native voice that can hand one reply to its engine as a single request, so
   * the engine can synthesise one sentence ahead instead of waiting for each
   * sentence to finish before asking for the next. The last utterance's `onend`
   * fires once when the whole reply has played; an utterance whose call fails
   * fires its own `onerror`, and a failed whole-reply call fires the last
   * utterance's `onerror` instead of replaying the reply on another voice. A
   * synthesiser that speaks one utterance per call omits this, and the engine
   * keeps its per-utterance chain.
   */
  speakReply?(utterances: readonly ReadAloudUtteranceLike[]): void;
}

export interface ReadAloudSnapshot {
  readonly state: ReadAloudState;
  readonly messageId: string | null;
  readonly availability: ReadAloudAvailability;
  readonly status: ReadAloudStatus;
  /**
   * The opening of what is being read. The announcement includes it so that
   * starting a second message produces new live-region text: the action and the
   * speaker are identical, and a screen-reader user would otherwise get no
   * confirmation that the reply changed.
   */
  readonly reading: string | null;
  /**
   * The local voices, best first, for a control that lets a reader choose one.
   * Empty until the platform has announced them.
   */
  readonly voices: readonly ReadAloudVoiceLike[];
  /**
   * The voice name the reader chose, or `null` for the automatic choice. A name
   * this device no longer offers reads as `null` here, so the control shows the
   * choice that is actually in effect.
   */
  readonly preferred: string | null;
  /**
   * The stored name this device no longer offers, or `null`. `preferred` is what
   * is in effect; this is what the reader can get back by reinstalling the voice.
   */
  readonly stale: string | null;
  /** Whether this build ships the bundled engine, and what it reports. */
  readonly bundled: ReadAloudBundledState;
  /**
   * The bundled voices this build ships, in index order. Empty on a shell with
   * no bundled engine and on one that reports no list.
   */
  readonly bundledVoices: readonly SpeechVoice[];
  /** The index a bundled reply uses when nobody has chosen a voice. */
  readonly bundledDefaultSpeaker: number;
  /**
   * The bundled voice in effect, or `null` for the default. A stored name this
   * build no longer ships reads as `null`, so the control shows the voice that
   * is actually used rather than one that no longer exists.
   */
  readonly bundledSpeaker: number | null;
  /**
   * The stored bundled name this build no longer ships, or `null`. It mirrors
   * the platform {@link ReadAloudSnapshot.stale}: the voice in effect is the
   * default, and the picker says which name went missing instead of silently
   * reading replies in a voice nobody chose.
   */
  readonly bundledStale: string | null;
  /** The engine choice in effect; an unhonourable pin reads as `automatic`. */
  readonly engineChoice: ReadAloudEngineChoice;
  /** The stored pin this build cannot honour, or `null`. */
  readonly enginePinned: ReadAloudEngineChoice | null;
  /** The engine the current or next reply uses. */
  readonly engine: ReadAloudVoiceEngine;
}

export interface ReadAloudEngine {
  /** Stable identity for `useSyncExternalStore`. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Stable identity, and the same object while nothing has changed. */
  readonly snapshot: () => ReadAloudSnapshot;
  readonly speak: (input: { readonly messageId: string; readonly text: string }) => void;
  readonly stop: () => void;
  /**
   * Re-reads the platform voice list. A control calls this on mount: on a
   * browser that fills its voice list after the first render, this is what
   * turns `pending` into an answer.
   */
  readonly refresh: () => void;
  /**
   * Chooses the voice by name, or `null` to return to the automatic choice. It
   * changes the next utterance, not the one already speaking. Persisting the
   * name is the caller's job; the engine only holds the choice in memory.
   */
  readonly setPreferredVoice: (name: string | null) => void;
  /**
   * Chooses the engine, or `automatic`. It changes the next reply, not the one
   * already speaking. Persisting the choice is the caller's job, like the voice.
   */
  readonly setPreferredEngine: (choice: ReadAloudEngineChoice) => void;
  /**
   * Chooses the bundled voice by preset name, or `null` for the default. A name
   * this build does not ship is held but reads as the default. It changes the
   * next reply; persisting the name is the caller's job.
   */
  readonly setPreferredBundledVoice: (name: string | null) => void;
  /**
   * Speaks one short sample in a voice, so a reader can hear a choice before
   * keeping it. Any reply being read is silenced, and the sample leaves the
   * engine idle. Returns whether a sample was actually spoken.
   */
  readonly preview: (name: string | null) => boolean;
}

/**
 * One utterance's worth of text. Platforms differ in how much they accept in a
 * single utterance and some truncate silently, so a reply is chained in pieces
 * of roughly a long paragraph. Chaining also makes Stop take effect at the next
 * boundary instead of dropping audio that is already queued.
 */
export const READ_ALOUD_SEGMENT_MAX = 240;

/**
 * The most text one read-aloud session takes. A reply is bounded by its output
 * budget — 8,192 tokens at the longest setting is well under 40,000 characters
 * — so this ceiling is a guard against a pathological input, not a length the
 * product offers.
 */
export const READ_ALOUD_TEXT_MAX = 48_000;

/**
 * The engine's speaking rate. The platform default is 1; naming it keeps the
 * playback identical across platforms that start from another value.
 */
export const READ_ALOUD_RATE = 1;

/**
 * How much of the opening the announcement repeats. Short enough to be one
 * clause in a live region, long enough to tell two replies apart.
 */
export const READ_ALOUD_ANNOUNCEMENT_MAX = 72;

/**
 * How long one press waits for the bundled engine's answer before it falls back
 * to the platform voice.
 *
 * Two seconds is below the point where a press reads as broken, and it leaves
 * room for the cold runtime and model check `speech_available` does. A build
 * slower than that reads one reply in the platform voice; the late answer still
 * reaches the control for the next reply. Without a bound, a probe that never
 * settles would leave the press stranded with no state and no announcement.
 */
export const READ_ALOUD_ENGINE_WAIT_MS = 2_000;

/** Entity references that survive into speech. `&amp;` is decoded last. */
const ENTITIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/&nbsp;/gi, " "],
  [/&lt;/gi, "<"],
  [/&gt;/gi, ">"],
  [/&quot;/gi, '"'],
  [/&#39;/g, "'"],
  [/&apos;/gi, "'"],
  [/&mdash;/gi, "—"],
  [/&ndash;/gi, "–"],
  [/&hellip;/gi, "…"],
  [/&amp;/gi, "&"]
];

/**
 * The prose of one Markdown reply, ready to be spoken.
 *
 * Code fences are dropped rather than read: a page of punctuation and
 * indentation read aloud is noise, and the transcript still shows it. Everything
 * else keeps its words — an image reads its description, a link reads its text
 * and never its URL, a table reads its cells in row order, and emphasis markers
 * disappear.
 *
 * Bare URLs are left alone when they appear as text. Reading a URL character by
 * character is closer to the truth than guessing at its title, and a reply that
 * wants a friendly form writes one as a link.
 */
export function readableSpeech(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");

  // Fenced code, closed first, then an unterminated fence that runs to the end.
  text = text.replace(/(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:```|~~~)[ \t]*(?=\n|$)/g, "$1");
  text = text.replace(/(^|\n)[ \t]*(?:```|~~~)[\s\S]*$/, "$1");

  // Inline code keeps its text: `max_tokens` is a word worth hearing.
  text = text.replace(/`([^`\n]+)`/g, "$1");

  // An image reads its description; a link reads its text, never its target.
  // A target URL may itself contain one balanced pair, as Wikipedia's do.
  text = text.replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1");
  text = text.replace(/<\/?[a-zA-Z][^>\n]*>/g, "");

  // Block syntax: headings, quotes, list markers, rules, table separators.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, "");
  text = text.replace(/^[ \t]{0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+/gm, "");
  text = text.replace(/^[ \t]*([-*_])[ \t]*(?:\1[ \t]*){2,}$/gm, "");
  text = text.replace(
    /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm,
    ""
  );
  // A table row reads as its cells; the outer pipes are not words.
  text = text.replace(/^[ \t]*\|[ \t]*/gm, "");
  text = text.replace(/[ \t]*\|[ \t]*$/gm, "");
  text = text.replace(/[ \t]*\|[ \t]*/g, ", ");

  // Emphasis. Underscores only pair at word boundaries, so `snake_case_name`
  // stays one word.
  text = text.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
  text = text.replace(/(\*)(?=\S)([^*\n]*?\S)\1/g, "$2");
  text = text.replace(/(?<![\p{L}\p{N}])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}])/gu, "$1");

  for (const [pattern, replacement] of ENTITIES) text = text.replace(pattern, replacement);

  // One line per spoken unit: paragraphs, headings and list items are all
  // boundaries, and stray blanks carry nothing.
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const collapsed = line.replace(/[ \t]+/g, " ").trim();
    if (collapsed !== "") lines.push(collapsed);
  }

  const joined = lines.join("\n");
  if (joined.length <= READ_ALOUD_TEXT_MAX) return joined;
  // Cut at a sentence boundary near the ceiling so the last words heard are a
  // whole sentence rather than half of one.
  const budget = joined.slice(0, READ_ALOUD_TEXT_MAX);
  const lastSentence = Math.max(
    budget.lastIndexOf(". "),
    budget.lastIndexOf("! "),
    budget.lastIndexOf("? ")
  );
  return (lastSentence > 0 ? budget.slice(0, lastSentence + 1) : budget).trim();
}

/** Splits one block into sentences, keeping terminal punctuation. */
function sentences(block: string): string[] {
  const found: string[] = [];
  let start = 0;
  // Built per call. A shared `/g` regex carries `lastIndex` between calls, so
  // the next caller inherits whatever this one stopped at.
  const sentenceEnd = /[.!?…]+["'”’)\]]*/g;
  for (let match = sentenceEnd.exec(block); match !== null; match = sentenceEnd.exec(block)) {
    const end = match.index + match[0].length;
    // "3.5" and "v1.2.0" end a run of punctuation mid-word, not a sentence.
    const next = block.slice(end, end + 1);
    if (next !== "" && !/\s/.test(next)) continue;
    const sentence = block.slice(start, end).trim();
    if (sentence !== "") found.push(sentence);
    start = end;
  }
  const tail = block.slice(start).trim();
  if (tail !== "") found.push(tail);
  return found;
}

/** Cuts one over-long sentence at a space or comma, never at an arbitrary char. */
function wrap(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];

  const pieces: string[] = [];
  let rest = sentence;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const boundary = Math.max(window.lastIndexOf(" "), window.lastIndexOf(","));
    // A boundary in the first half would leave a stub; cut at the limit instead.
    const cut = boundary > max / 2 ? boundary + 1 : max;
    const piece = rest.slice(0, cut).trim();
    if (piece !== "") pieces.push(piece);
    rest = rest.slice(cut);
  }
  const tail = rest.trim();
  if (tail !== "") pieces.push(tail);
  return pieces;
}

/**
 * The utterances one reply is spoken in: paragraph and sentence boundaries
 * first, then a hard wrap for a sentence too long for one utterance.
 */
export function speechSegments(
  text: string,
  max: number = READ_ALOUD_SEGMENT_MAX
): readonly string[] {
  const segments: string[] = [];
  for (const block of text.split("\n")) {
    const trimmed = block.trim();
    if (trimmed === "") continue;
    for (const sentence of sentences(trimmed)) {
      for (const piece of wrap(sentence, max)) segments.push(piece);
    }
  }
  return segments;
}

/** `en_US` and `EN-us` both read as `en-us`. */
function languageTag(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, "-");
}

/** Whether the bundled voice reads this page language, matched by primary subtag. */
export function bundledSpeechSupports(lang: string): boolean {
  const primary = languageTag(lang).split("-")[0] ?? "";
  return primary === BUNDLED_READ_ALOUD_LANGUAGE;
}

/**
 * Scripts the bundled voice's English text front end cannot pronounce. A page
 * may be English while a reply quotes another script; that reply goes to the
 * platform engine instead of being read with English phonemes.
 */
const NON_LATIN_SCRIPT =
  /[\p{Script=Han}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hangul}\p{Script=Thai}]/u;

/** Whether the bundled voice can read this reply's text. */
export function bundledSpeechReads(text: string): boolean {
  return !NON_LATIN_SCRIPT.test(text);
}

/**
 * The engine a reply is read with, from the stored choice, what the build
 * reports, the page's language and the reply's script.
 *
 * A `bundled` pin on a build that has answered no is the case the control has
 * to explain: it reads as `automatic` — this build cannot provide what was
 * asked for — and the pin is reported separately, so the choice is neither
 * applied nor silently discarded. The boundary applies to every choice: the
 * bundled voice is used only on an English page, and only for a reply it can
 * pronounce. Everything else is read by the platform engine.
 */
export function chooseReadAloudEngine(input: {
  readonly stored: ReadAloudEngineChoice;
  readonly bundled: ReadAloudBundledState;
  readonly lang: string;
  readonly text: string;
}): ReadAloudEngineSelection {
  const pinned = input.stored === "bundled" && input.bundled.available === false ? "bundled" : null;
  const choice: ReadAloudEngineChoice = pinned === null ? input.stored : "automatic";
  // The cloud voice is a choice, not a fallback: it speaks whatever the page
  // says, and the build behind it decides whether a sentence reaches the
  // service or the bundle. So it is never re-routed here, and never pinned:
  // the fallback lives on the other side of the port.
  if (choice === "cloud") {
    return { choice, pinned, engine: "cloud" };
  }
  const bundledSpeaks =
    input.bundled.available === true &&
    bundledSpeechSupports(input.lang) &&
    bundledSpeechReads(input.text);
  return {
    choice,
    pinned,
    engine: choice !== "platform" && bundledSpeaks ? "bundled" : "platform"
  };
}

/**
 * The sentence a preview speaks. Short, ordinary prose: a voice that reads this
 * comfortably will read a reply comfortably, and it is long enough to hear the
 * rhythm rather than one clipped word.
 */
export const READ_ALOUD_PREVIEW_TEXT =
  "This is how Cottage will read a reply aloud, one sentence at a time.";

/**
 * A voice that sounds synthesised rather than spoken. These are Apple's novelty
 * and effect voices: they are local, they report an `en-US` language, and they
 * sit in the same list as the ordinary voices, so without this they would be
 * candidates for reading a reply.
 */
const NOVELTY_VOICE =
  /^(bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|hysterical|deranged|pipe organ|basso|blowfish)$/;

/**
 * The older Apple compact voices. They are legible but flat, and they predate
 * the natural-sounding set; ranking them below ordinary voices is what stops
 * "Albert" from being the answer on a Mac that has Samantha.
 */
const LEGACY_COMPACT_VOICE =
  /^(albert|agnes|bruce|fred|junior|kathy|princess|ralph|vicki|victoria)$/;

/**
 * Voices that are usually the best a platform has without a download. Matched
 * against the name with any language or quality suffix removed, so "Samantha
 * (Enhanced)" and "Samantha" both count.
 */
const NATURAL_VOICE = new Set([
  // Apple
  "alex",
  "allison",
  "arthur",
  "ava",
  "catherine",
  "daniel",
  "evan",
  "fiona",
  "gordon",
  "joelle",
  "karen",
  "lekha",
  "martha",
  "moira",
  "nathan",
  "nicky",
  "noelle",
  "oliver",
  "rishi",
  "samantha",
  "serena",
  "susan",
  "tessa",
  "tom",
  "veena",
  "zoe",
  // Microsoft (local SAPI voices; the "Online" ones are remote and gated out)
  "aria",
  "george",
  "hazel",
  "mark",
  "zira"
]);

/** A downloaded or neural voice, whatever its name: the best quality tier. */
const QUALITY_VOICE = /(premium|enhanced|neural|natural)/i;

/** The name without its language or quality suffix: `Eddy (English (US))` → `eddy`. */
function voiceBaseName(name: string): string {
  const cut = name.split("(")[0] ?? name;
  return cut.trim().toLowerCase();
}

/**
 * How good one local voice is likely to sound, higher being better. The score
 * is a ranking, not a claim about a particular recording: it puts a downloaded
 * quality voice above a natural-sounding stock voice, above the system default,
 * above an ordinary voice, and the novelty and legacy voices at the bottom.
 */
export function readAloudVoiceScore(voice: ReadAloudVoiceLike): number {
  const name = voiceBaseName(voice.name);
  let score = 0;

  if (QUALITY_VOICE.test(voice.name)) score += 100;
  if (NATURAL_VOICE.has(name)) score += 40;
  if (voice.default === true) score += 20;
  if (NOVELTY_VOICE.test(name)) score -= 200;
  else if (LEGACY_COMPACT_VOICE.test(name)) score -= 60;

  return score;
}

/**
 * The voices a reply may be read in, best first. Local only — the gate is the
 * same one {@link chooseReadAloudVoice} applies — and with the language the
 * caller asks for ranked above the same language in another region. Ties keep
 * the platform's order, which is a stable order the control can rely on.
 *
 * Region outweighs the system-default flag: a reading app should speak the
 * language it is reading, so an English (India) system voice does not beat an
 * English (United States) one when the page asks for the latter. Quality still
 * outweighs both, so a downloaded voice in another region is not discarded.
 */
export function rankReadAloudVoices(
  voices: readonly ReadAloudVoiceLike[],
  lang: string
): readonly ReadAloudVoiceLike[] {
  const wanted = languageTag(lang);
  const base = wanted.split("-")[0] ?? wanted;

  const region = (voice: ReadAloudVoiceLike): number => {
    const tag = languageTag(voice.lang);
    if (tag === wanted) return 60;
    if ((tag.split("-")[0] ?? "") === base) return 30;
    return 0;
  };

  return voices
    .filter(isReadAloudVoiceUsable)
    .map((voice, index) => ({ voice, index, rank: readAloudVoiceScore(voice) + region(voice) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map((entry) => entry.voice);
}

/**
 * Whether the gate admits this voice: a voice the platform reports as local, or
 * the app's own voice, whose text goes to the sealed model service the reply
 * already came from. A platform voice that reports itself remote is never
 * admitted.
 */
function isReadAloudVoiceUsable(voice: ReadAloudVoiceLike): boolean {
  return voice.localService === true || voice.appVoice === true;
}

/** The local or app voice with this exact name, or `null`. */
export function findReadAloudVoice(
  voices: readonly ReadAloudVoiceLike[],
  name: string
): ReadAloudVoiceLike | null {
  return voices.find((voice) => isReadAloudVoiceUsable(voice) && voice.name === name) ?? null;
}

/**
 * The voice to read with, or `null` when this device has none it can use
 * without sending the text away.
 *
 * A voice the platform reports as remote is never returned, whatever else is
 * available: it is the one choice that would break the promise this module
 * makes. A stored choice wins while the platform still offers it; otherwise the
 * ranking decides, and the platform's order breaks a tie.
 */
export function chooseReadAloudVoice(
  voices: readonly ReadAloudVoiceLike[],
  lang: string,
  preferred?: string | null
): ReadAloudVoiceLike | null {
  if (preferred !== null && preferred !== undefined) {
    const chosen = findReadAloudVoice(voices, preferred);
    if (chosen !== null) return chosen;
  }
  return rankReadAloudVoices(voices, lang)[0] ?? null;
}

function voicesOf(synth: ReadAloudSynth): readonly ReadAloudVoiceLike[] {
  try {
    return synth.getVoices();
  } catch {
    // A platform that throws here has no usable voice list.
    return [];
  }
}

/**
 * The browser's own content language, as a voice-matching hint.
 *
 * Read live rather than captured, so a page that changes language between two
 * replies is matched against the language in force. The hands-free loop reads
 * it through the same function, so one surface cannot decide a reply is English
 * while the other decides it is not.
 */
export function readPageLanguage(): string {
  const navigatorLike = (globalThis as { readonly navigator?: { readonly language?: string } })
    .navigator;
  return navigatorLike?.language ?? "en";
}

/** The opening clause a live region carries, cut at a word boundary. */
function announcementExcerpt(segment: string): string {
  const text = segment.replace(/\s+/g, " ").trim();
  if (text.length <= READ_ALOUD_ANNOUNCEMENT_MAX) return text;
  const cut = text.slice(0, READ_ALOUD_ANNOUNCEMENT_MAX);
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

/**
 * Builds an engine over whatever synthesiser `resolveSynth` hands back. The
 * resolver is called per operation rather than once, so a build that gains a
 * synthesiser after load — or a test that installs one — is picked up without a
 * stale `null`.
 */
/**
 * The list a platform with no voices hands to a control. One shared array: a
 * fresh `[]` on every snapshot would be a new object on every render.
 */
const NO_VOICES: readonly ReadAloudVoiceLike[] = Object.freeze([]);

/** The bundled engine's answer, once this build has given one. */
interface BundledAnswer {
  readonly available: boolean;
  readonly reason: string | null;
  /** The voices the shell reported, in index order, or `undefined`. */
  readonly voices?: readonly SpeechVoice[];
  /** The index the shell uses when no speaker is chosen. */
  readonly defaultSpeaker?: number;
}

/** The list a bundled shell with no voice table hands to a control. */
const NO_BUNDLED_VOICES: readonly SpeechVoice[] = Object.freeze([]);

/** Test seams and the page's own language, for a build with a bundled engine. */
export interface ReadAloudDeps {
  /** The bundled engine, or a resolver that returns `null` for a build without one. */
  readonly speech?: () => SpeechOutput | null;
  /** The stored engine choice; `automatic` when there is none. */
  readonly readEngine?: () => ReadAloudEngineChoice;
  /** The stored bundled voice name; the default voice when there is none. */
  readonly readSpeaker?: () => string | null;
  /** The page's language (`navigator.language`). Production reads it live. */
  readonly language?: () => string;
  /** Test seam: how long a press waits for the bundled engine's answer. */
  readonly holdTimeoutMs?: number;
  /** Test seam: the clock behind the estimated word highlight. */
  readonly now?: () => number;
  /** Test seam: timer scheduling behind the estimated word highlight. */
  readonly setTimer?: (ms: number, run: () => void) => () => void;
}

function defaultWordTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => {
    clearTimeout(timer);
  };
}

export function createReadAloud(
  resolveSynth: () => ReadAloudSynth | null,
  readPreferred: () => string | null = () => null,
  deps: ReadAloudDeps = {}
): ReadAloudEngine {
  const listeners = new Set<() => void>();
  const resolveSpeech = deps.speech ?? (() => null);
  const language = deps.language ?? readPageLanguage;

  let state: ReadAloudState = "idle";
  let messageId: string | null = null;
  let reading: string | null = null;
  let status: ReadAloudStatus = "idle";
  /** Whether the platform has given a definitive answer about its voices. */
  let settled = false;
  let detachVoices: (() => void) | null = null;

  /** What the reader chose, or `null` for the automatic choice. */
  let preferred: string | null = readPreferred();
  /** What the reader chose among the bundled voices, or `null` for the default. */
  let preferredBundled: string | null = deps.readSpeaker?.()?.trim() || null;
  /** The reader's engine choice. An unhonourable pin reads as automatic below. */
  let engineChoice: ReadAloudEngineChoice = readEngineChoice();
  /** The bundled engine's answer, or `null` while it has not given one. */
  let bundledAnswer: BundledAnswer | null = null;
  let probingBundled: Promise<BundledAnswer> | null = null;
  /** The stable object a snapshot hands out; replaced only when it changes. */
  let bundledCache: ReadAloudBundledState | null = null;
  /** The ranked local voices, rebuilt only when the platform's list changes. */
  let ranked: {
    readonly source: readonly ReadAloudVoiceLike[];
    readonly key: string;
    readonly voices: readonly ReadAloudVoiceLike[];
  } | null = null;

  let segments: readonly string[] = [];
  let cursor = 0;
  let voice: ReadAloudVoiceLike | null = null;
  /** The engine the reply being spoken uses, or `null` when nothing speaks. */
  let activeEngine: ReadAloudVoiceEngine | null = null;
  /**
   * Bumped by every start, stop and failure. A callback from an earlier run
   * carries an older number and writes nothing, which is what keeps a cancelled
   * utterance's late `onend` from restarting the queue.
   */
  let run = 0;
  /**
   * Bumped by every press, preview and stop. A press that waits for the bundled
   * engine's answer carries an older number and starts nothing when it settles.
   */
  let speakRequest = 0;
  /** The last object handed to a subscriber; replaced only when it changes. */
  let cached: ReadAloudSnapshot | null = null;

  /** The highlight target of the run that owns the word clock, if any. */
  let highlightTarget: string | null = null;
  let detachSegment: (() => void) | null = null;

  const wordClock = createWordClock({
    now: deps.now ?? Date.now,
    setTimer: deps.setTimer ?? defaultWordTimer,
    onWord: (word) => {
      if (highlightTarget !== null) spokenHighlight.setWord(highlightTarget, word);
    }
  });

  const beginHighlight = (target: string): void => {
    highlightTarget = target;
    spokenHighlight.begin(target);
  };

  /** Starts the run's highlight on its first real playback report. */
  const ensureHighlight = (): void => {
    if (highlightTarget === null && messageId !== null) beginHighlight(messageId);
  };

  const stopHighlight = (): void => {
    wordClock.stop();
    const target = highlightTarget;
    highlightTarget = null;
    const detach = detachSegment;
    detachSegment = null;
    detach?.();
    if (target !== null) spokenHighlight.end(target);
  };

  function readEngineChoice(): ReadAloudEngineChoice {
    const stored = deps.readEngine?.() ?? "automatic";
    return isReadAloudEngine(stored) ? stored : "automatic";
  }

  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };

  /**
   * The local voices for a control, best first. `getVoices()` may hand back a
   * fresh array of equal contents on every call, so the ranked list is cached
   * by its contents; otherwise every snapshot would be a new object and every
   * subscriber would re-render on an idle tick.
   */
  const localVoices = (voices: readonly ReadAloudVoiceLike[]): readonly ReadAloudVoiceLike[] => {
    // Identity is only a fast path: a platform may hand back a fresh array of
    // equal contents on every call, so the contents key is what decides.
    if (ranked !== null && ranked.source === voices) return ranked.voices;
    const key = voices
      .map(
        (entry) =>
          `${entry.name}\u0000${entry.lang}\u0000${entry.localService ? 1 : 0}\u0000${entry.appVoice ? 1 : 0}`
      )
      .join("\u0001");
    if (ranked !== null && ranked.key === key) {
      ranked = { source: voices, key, voices: ranked.voices };
      return ranked.voices;
    }
    const sorted = rankReadAloudVoices(voices, language());
    ranked = { source: voices, key, voices: sorted };
    return sorted;
  };

  /**
   * The bundled engine's state as the control reads it. `supported` is asked of
   * the resolver each time, because a native shell may not have finished
   * detecting its platform when the module loads.
   */
  const bundledState = (): ReadAloudBundledState => {
    const supported = resolveSpeech() !== null;
    const available = supported ? (bundledAnswer?.available ?? null) : false;
    const reason = supported ? (bundledAnswer?.reason ?? null) : null;
    if (
      bundledCache !== null &&
      bundledCache.supported === supported &&
      bundledCache.available === available &&
      bundledCache.reason === reason
    ) {
      return bundledCache;
    }
    bundledCache = { supported, available, reason };
    return bundledCache;
  };

  /**
   * The bundled voice table the control reads. The index a stored name selects
   * comes from {@link bundledSpeakerIndex}, the same rule the hands-free reply
   * uses, so the two paths cannot drift.
   */
  const bundledVoices = (): readonly SpeechVoice[] => bundledAnswer?.voices ?? NO_BUNDLED_VOICES;

  const bundledDefaultSpeaker = (): number => {
    if (bundledAnswer?.defaultSpeaker !== undefined) return bundledAnswer.defaultSpeaker;
    const first = bundledVoices()[0];
    return first?.index ?? 0;
  };

  /**
   * Asks the build whether the bundled engine can speak. The answer is cached
   * for the life of the engine: a missing model or runtime does not appear
   * halfway through a session, and re-probing on every reply would make the
   * first press wait.
   *
   * The promise is returned so a press that arrives before the answer can wait
   * for it instead of silently choosing the platform voice for one reply.
   */
  const probeBundled = (): Promise<BundledAnswer | null> => {
    const speech = resolveSpeech();
    if (speech === null) return Promise.resolve(null);
    if (bundledAnswer !== null) return Promise.resolve(bundledAnswer);
    if (probingBundled !== null) return probingBundled;

    const ask = (): Promise<BundledAnswer> => {
      let asked: ReturnType<SpeechOutput["availability"]>;
      try {
        asked = speech.availability();
      } catch {
        return Promise.resolve({ available: false, reason: "failed" });
      }
      return Promise.resolve(asked).then(
        (answer) => ({
          available: answer.available === true,
          reason: answer.available === true ? null : (answer.reason ?? "failed"),
          ...(answer.voices === undefined ? {} : { voices: answer.voices }),
          ...(answer.defaultSpeaker === undefined ? {} : { defaultSpeaker: answer.defaultSpeaker })
        }),
        () => ({ available: false, reason: "failed" })
      );
    };

    probingBundled = ask().then((next) => {
      probingBundled = null;
      const changed =
        bundledAnswer?.available !== next.available ||
        bundledAnswer?.reason !== next.reason ||
        bundledAnswer?.voices !== next.voices ||
        bundledAnswer?.defaultSpeaker !== next.defaultSpeaker;
      bundledAnswer = next;
      if (changed) {
        bundledCache = null;
        cached = null;
        emit();
      }
      return next;
    });
    return probingBundled;
  };

  /** The engine a reply would use now, from the choice, the build, the page and the reply. */
  const selection = (text: string): ReadAloudEngineSelection =>
    chooseReadAloudEngine({
      stored: engineChoice,
      bundled: bundledState(),
      lang: language(),
      text
    });

  const availability = (
    synth: ReadAloudSynth | null,
    voices: readonly ReadAloudVoiceLike[],
    engine: ReadAloudVoiceEngine
  ): ReadAloudAvailability => {
    // The bundled engine answers on its own: a device with no platform voice
    // still reads aloud when the model is there. The cloud voice does too: it
    // is a port, not a platform synthesiser, and its own fallback covers a
    // sentence the service cannot speak.
    if (engine === "bundled" || engine === "cloud") return "available";
    if (synth === null) return "unsupported";
    // An empty list is the normal first moment of a page's life, not a refusal;
    // only a platform that has finished announcing its voices can say no.
    if (voices.length === 0) return settled ? "no-local-voice" : "pending";
    return voices.some((entry) => entry.localService === true) ? "available" : "no-local-voice";
  };

  const attachVoices = (synth: ReadAloudSynth): void => {
    if (detachVoices !== null || synth.onVoicesChanged === undefined) return;
    detachVoices = synth.onVoicesChanged(() => {
      settled = true;
      // The platform can add, remove or re-default a voice; the list and the
      // voice objects the control showed are both stale now.
      ranked = null;
      cached = null;
      emit();
    });
  };

  const silence = (): void => {
    // Both native engines stop through the speech port; only the platform
    // engine has a synthesiser to cancel. A cloud reply is stopped the same way
    // a bundled one is, and its in-flight request goes with it. Before any
    // reply has chosen an engine, the sound to cut is a preview on the platform
    // synthesiser, so that is what is cancelled.
    if (activeEngine === "bundled" || activeEngine === "cloud") {
      try {
        resolveSpeech()?.stop();
      } catch {
        // A shell that refuses to stop has nothing left to play.
      }
      return;
    }
    const synth = resolveSynth();
    if (synth === null) return;
    try {
      synth.cancel();
    } catch {
      // A synthesiser that refuses to cancel is already silent.
    }
  };

  const reset = (): void => {
    stopHighlight();
    segments = [];
    cursor = 0;
    voice = null;
    activeEngine = null;
    messageId = null;
    reading = null;
    state = "idle";
    cached = null;
  };

  const speechFailureStatus = (
    error: unknown
  ): Extract<ReadAloudStatus, "plan-required" | "entitlement" | "unavailable"> | null => {
    const message =
      typeof error === "string"
        ? error
        : error instanceof Error
          ? error.message
          : typeof error === "object" &&
              error !== null &&
              typeof (error as { message?: unknown }).message === "string"
            ? (error as { message: string }).message
            : "";
    const lower = message.toLowerCase();
    if (
      lower.includes("usage_denied") ||
      lower.includes("tts-plan-required") ||
      lower.includes("plan-required")
    ) {
      return "plan-required";
    }
    if (lower.includes("entitlement_required") || lower.includes("tts-entitlement-required")) {
      return "entitlement";
    }
    if (
      lower.includes("usage_sink_unavailable") ||
      lower.includes("tts-unavailable") ||
      lower.includes("unavailable")
    ) {
      return "unavailable";
    }
    return null;
  };

  const fail = (
    next: Extract<
      ReadAloudStatus,
      "failed" | "empty" | "plan-required" | "entitlement" | "unavailable"
    >
  ): void => {
    run += 1;
    silence();
    reset();
    status = next;
    emit();
  };

  const finish = (): void => {
    reset();
    status = "idle";
    emit();
  };

  const speakNext = (synth: ReadAloudSynth, current: number): void => {
    if (current !== run || state !== "speaking" || activeEngine !== "platform") return;

    const segmentIndex = cursor;
    const text: string | undefined = segments[segmentIndex];
    if (text === undefined) {
      finish();
      return;
    }
    cursor += 1;

    let utterance: ReadAloudUtteranceLike;
    try {
      utterance = synth.createUtterance(text);
    } catch {
      fail("failed");
      return;
    }

    utterance.lang = voice?.lang ?? language();
    utterance.voice = voice;
    utterance.rate = READ_ALOUD_RATE;
    const baseWord = wordsBeforeSegment(segments, segmentIndex);
    let segmentStarted = false;
    const beginSegment = (): void => {
      if (segmentStarted || current !== run || state !== "speaking") return;
      segmentStarted = true;
      ensureHighlight();
      wordClock.start([text], baseWord);
    };
    utterance.onstart = beginSegment;
    utterance.onboundary = (event) => {
      if (current !== run) return;
      beginSegment();
      wordClock.exact(event.charIndex);
    };
    utterance.onend = () => {
      if (current !== run) return;
      // The next sentence has not started yet: clear this one's highlight
      // until its `onstart` reports real playback.
      stopHighlight();
      speakNext(synth, current);
    };
    utterance.onerror = (event) => {
      if (current !== run) return;
      if (isCancellation(event)) {
        // The platform or native side interrupted without an engine stop. End
        // the queue, so the control does not claim to be reading silence.
        reset();
        status = "stopped";
        emit();
        return;
      }
      const denied = speechFailureStatus(event.error);
      fail(denied ?? "failed");
    };

    try {
      synth.speak(utterance);
    } catch {
      fail("failed");
    }
  };

  /**
   * Hands the whole reply to a synth that speaks a list as one job. Order is the
   * prepared order; the reply settles once, on the last utterance's `onend`, so
   * a stop or failure on any utterance ends the queue through the same
   * handlers as the per-utterance chain.
   */
  const speakWholeReply = (
    synth: ReadAloudSynth,
    prepared: readonly string[],
    current: number
  ): void => {
    const utterances: ReadAloudUtteranceLike[] = [];
    try {
      for (const text of prepared) {
        const utterance = synth.createUtterance(text);
        utterance.lang = voice?.lang ?? language();
        utterance.voice = voice;
        utterance.rate = READ_ALOUD_RATE;
        utterances.push(utterance);
      }
    } catch {
      fail("failed");
      return;
    }
    const last = utterances[utterances.length - 1];
    if (last === undefined) {
      finish();
      return;
    }
    const onError = (event: { readonly error?: string }): void => {
      if (current !== run) return;
      if (isCancellation(event)) {
        // The platform or native side interrupted without an engine stop. End
        // the queue, so the control does not claim to be reading silence.
        reset();
        status = "stopped";
        emit();
        return;
      }
      const denied = speechFailureStatus(event.error);
      fail(denied ?? "failed");
    };
    utterances.forEach((utterance, index) => {
      utterance.onend = null;
      utterance.onerror = onError;
      const baseWord = wordsBeforeSegment(prepared, index);
      let segmentStarted = false;
      const beginSegment = (): void => {
        if (segmentStarted || current !== run || state !== "speaking") return;
        segmentStarted = true;
        ensureHighlight();
        wordClock.start([utterance.text], baseWord);
      };
      utterance.onstart = beginSegment;
      utterance.onboundary = (event) => {
        if (current !== run) return;
        beginSegment();
        wordClock.exact(event.charIndex);
      };
      utterance.onend = () => {
        if (current === run) stopHighlight();
      };
    });
    last.onend = () => {
      if (current === run) finish();
    };
    try {
      synth.speakReply?.(utterances);
    } catch {
      fail("failed");
    }
  };

  /**
   * Speaks a whole reply through one native engine. The call is one command, so
   * every sentence of the reply is produced by the same voice: the engine is
   * named once, here, and the build never changes it mid-reply. The platform
   * path chains utterances on the one voice chosen above, unless its synth can
   * take the whole list as one job.
   */
  const speakBundled = (
    speech: SpeechOutput,
    prepared: readonly string[],
    input: { readonly messageId: string; readonly text: string },
    engine: "bundled" | "cloud"
  ): void => {
    run += 1;
    const current = run;
    silence();
    stopHighlight();

    segments = prepared;
    cursor = 0;
    voice = null;
    activeEngine = engine;
    messageId = input.messageId;
    reading = announcementExcerpt(prepared[0] ?? "");
    state = "speaking";
    status = "started";
    cached = null;
    let begun = false;
    let clockStarted = false;
    const startAt = (segment?: number): void => {
      if (current !== run || state !== "speaking") return;
      if (!begun) {
        begun = true;
        ensureHighlight();
      }
      if (segment === undefined) {
        if (clockStarted) return;
        clockStarted = true;
        wordClock.start(prepared, 0);
        return;
      }
      clockStarted = true;
      wordClock.start([prepared[segment]!], wordsBeforeSegment(prepared, segment));
    };
    const detaches: Array<() => void> = [];
    if (speech.subscribeStarted !== undefined) {
      detaches.push(speech.subscribeStarted(() => startAt()));
    }
    if (speech.subscribeSegment !== undefined) {
      detaches.push(
        speech.subscribeSegment((segment) => {
          if (typeof segment !== "number" || !Number.isInteger(segment) || segment < 0) return;
          if (segment >= prepared.length) return;
          startAt(segment);
        })
      );
    }
    detachSegment = () => {
      for (const detach of detaches) detach();
    };
    emit();

    let started: Promise<void>;
    try {
      started = speech.speak(prepared, {
        ...bundledSpeakOptions(bundledVoices(), preferredBundled),
        engine,
        // The cloud voice is sent through the proxy the chat surface uses, so
        // the read-aloud route and the chat route cannot point at different
        // services. The bundled engine ignores it.
        proxyUrl: M1_PROXY_URL
      });
    } catch {
      fail("failed");
      return;
    }
    // A shell that reports neither a first frame nor a segment has no start
    // event to wait on: begin once the job has actually been handed to it.
    if (speech.subscribeStarted === undefined && speech.subscribeSegment === undefined) startAt();
    Promise.resolve(started).then(
      () => {
        if (current === run) finish();
      },
      (error: unknown) => {
        if (current !== run) return;
        const denied = speechFailureStatus(error);
        fail(denied ?? "failed");
      }
    );
  };

  /** The platform path: one voice, chosen once, and its utterances chained. */
  const speakPlatform = (
    prepared: readonly string[],
    input: { readonly messageId: string; readonly text: string }
  ): void => {
    const synth = resolveSynth();
    if (synth === null) {
      fail("failed");
      return;
    }
    attachVoices(synth);

    const voices = voicesOf(synth);
    const chosen = chooseReadAloudVoice(voices, language(), preferred);
    if (chosen === null) {
      // A platform that has announced its voices and offers none we can use is
      // a refusal, and the control says why. An empty list is not that answer
      // yet, so it is not recorded as one.
      if (voices.length > 0) settled = true;
      fail("failed");
      return;
    }

    run += 1;
    const current = run;
    silence();
    stopHighlight();

    segments = prepared;
    cursor = 0;
    voice = chosen;
    activeEngine = "platform";
    messageId = input.messageId;
    reading = announcementExcerpt(prepared[0] ?? "");
    state = "speaking";
    status = "started";
    cached = null;
    emit();
    if (synth.speakReply !== undefined) speakWholeReply(synth, prepared, current);
    else speakNext(synth, current);
  };

  const startSpeaking = (
    prepared: readonly string[],
    input: { readonly messageId: string; readonly text: string }
  ): void => {
    const engine = selection(input.text).engine;
    // Both native engines speak through the same port, so the choice is the only
    // difference between them: the cloud voice keeps the bundle behind it for a
    // sentence the service cannot speak, and the engine it was asked for is what
    // every sentence of the reply is told.
    if (engine !== "platform") {
      const speech = resolveSpeech();
      if (speech !== null) {
        speakBundled(speech, prepared, input, engine);
        return;
      }
    }
    speakPlatform(prepared, input);
  };

  /**
   * One press. When the page is English, the reply is one the bundled voice can
   * pronounce, and the build has not answered yet, the press waits for that
   * answer instead of reading the first reply in the platform voice and
   * switching on the next. The wait is bounded: a probe that never settles falls
   * back to the platform voice for this reply. Every press supersedes the one
   * before it, so a held press that a stop or a newer press overtook writes
   * nothing.
   */
  const speak: ReadAloudEngine["speak"] = (input) => {
    // A press supersedes any press still waiting for the build, including one
    // that ends in `empty` and speaks nothing.
    speakRequest += 1;
    const current = speakRequest;

    const prepared = speechSegments(readableSpeech(input.text));
    if (prepared.length === 0) {
      fail("empty");
      return;
    }

    const speech = resolveSpeech();
    // The wait is for an answer about the bundled engine, so a cloud press has
    // nothing to wait for: its voice is available whenever the port is, and the
    // bundle behind it is a fallback rather than the thing being chosen.
    const mayWait =
      speech !== null &&
      engineChoice !== "platform" &&
      engineChoice !== "cloud" &&
      bundledAnswer === null &&
      bundledSpeechSupports(language()) &&
      bundledSpeechReads(input.text);
    if (mayWait) {
      // Two seconds is below the point where a press reads as broken, and it
      // fits a cold runtime and model check. A slower build reads this reply in
      // the platform voice; the late answer still lands for the next one.
      const waitMs = deps.holdTimeoutMs ?? READ_ALOUD_ENGINE_WAIT_MS;
      let released = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const release = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (released || current !== speakRequest) return;
        released = true;
        startSpeaking(prepared, input);
      };
      timer = setTimeout(() => {
        if (released || current !== speakRequest) return;
        // A probe that never settles must not strand the press with no state
        // and no announcement. Record the negative answer this reply acts on;
        // a real answer that arrives later still updates the control.
        if (bundledAnswer === null) {
          bundledAnswer = { available: false, reason: "timeout" };
          bundledCache = null;
          cached = null;
          emit();
        }
        release();
      }, waitMs);
      void probeBundled().then(release);
      return;
    }

    // The answer cannot change this reply: the page is not English, the reply is
    // in another script, or the platform or cloud engine is pinned. Warm the
    // bundle for the next reply anyway, without making this one wait.
    if (
      speech !== null &&
      engineChoice !== "platform" &&
      engineChoice !== "cloud" &&
      bundledAnswer === null
    ) {
      void probeBundled();
    }
    startSpeaking(prepared, input);
  };

  const stop: ReadAloudEngine["stop"] = () => {
    // A press waiting for the bundled engine's answer must not start after a
    // stop, so idle is cancelled here as well.
    speakRequest += 1;
    if (state === "idle") {
      // A preview speaks outside the queue, so idle is not the same as silent.
      silence();
      return;
    }
    run += 1;
    silence();
    reset();
    status = "stopped";
    emit();
  };

  const refresh: ReadAloudEngine["refresh"] = () => {
    // A settings control is the first thing to ask on a cold start, so this is
    // where a bundled engine's answer is requested.
    void probeBundled();
    const synth = resolveSynth();
    if (synth === null) return;
    attachVoices(synth);
    if (settled) return;
    if (voicesOf(synth).length === 0) return;
    settled = true;
    emit();
  };

  const setPreferredVoice: ReadAloudEngine["setPreferredVoice"] = (name) => {
    // The store trims a name on the way in, so the engine does too, or the
    // control would show Automatic while the next launch read a stored name.
    const next = name === null ? null : name.trim() || null;
    if (next === preferred) return;
    preferred = next;
    cached = null;
    emit();
  };

  const setPreferredEngine: ReadAloudEngine["setPreferredEngine"] = (choice) => {
    const next = isReadAloudEngine(choice) ? choice : "automatic";
    if (next === engineChoice) return;
    engineChoice = next;
    // Pinning the bundled engine is a question about this build; answer it now
    // so the control can say whether the pin is honoured.
    if (next === "bundled") void probeBundled();
    cached = null;
    emit();
  };

  const setPreferredBundledVoice: ReadAloudEngine["setPreferredBundledVoice"] = (name) => {
    // Trimmed like the platform name, so the stored value and the one in force
    // cannot disagree by whitespace alone.
    const next = name === null ? null : name.trim() || null;
    if (next === preferredBundled) return;
    preferredBundled = next;
    cached = null;
    emit();
  };

  /**
   * One sample, outside the reply queue. A preview must not be mistaken for a
   * reply being read — it announces nothing and leaves the engine idle — but it
   * does silence one, because two voices in the room is worse than a stopped
   * reply the reader can start again.
   */
  const preview: ReadAloudEngine["preview"] = (name) => {
    const synth = resolveSynth();
    if (synth === null) return false;
    attachVoices(synth);

    const voices = voicesOf(synth);
    const chosen =
      (name === null ? null : findReadAloudVoice(voices, name)) ??
      chooseReadAloudVoice(voices, language(), preferred);
    if (chosen === null) return false;

    let utterance: ReadAloudUtteranceLike;
    try {
      utterance = synth.createUtterance(READ_ALOUD_PREVIEW_TEXT);
    } catch {
      return false;
    }

    const wasSpeaking = state !== "idle";
    speakRequest += 1;
    run += 1;
    silence();
    reset();
    if (wasSpeaking) {
      // The reply did stop, and the live region is the only thing that says so.
      status = "stopped";
      emit();
    }

    utterance.lang = chosen.lang;
    utterance.voice = chosen;
    utterance.rate = READ_ALOUD_RATE;
    utterance.onend = null;
    utterance.onerror = null;

    try {
      synth.speak(utterance);
      return true;
    } catch {
      return false;
    }
  };

  const snapshot = (): ReadAloudSnapshot => {
    const synth = resolveSynth();
    // One read of the platform list serves both the gate and the control: a
    // snapshot is taken per subscribed row, so this is the hot path.
    const raw = synth === null ? NO_VOICES : voicesOf(synth);
    const bundled = bundledState();
    const resolved = chooseReadAloudEngine({
      stored: engineChoice,
      bundled,
      lang: language(),
      // The snapshot answers which engine the next reply would use. The
      // reply's script is only known at the press, so it is not consulted here.
      text: ""
    });
    const current = availability(synth, raw, resolved.engine);
    const voices = synth === null ? NO_VOICES : localVoices(raw);
    const chosen =
      preferred !== null && findReadAloudVoice(voices, preferred) === null ? null : preferred;
    const stale = chosen === null && preferred !== null ? preferred : null;
    const bundledList = bundledVoices();
    const bundledSpeaker = bundledSpeakerIndex(bundledList, preferredBundled);
    // A stored name the reported table no longer ships is the default in
    // effect, and the control says so. An empty table is a build that has not
    // answered yet, which is not a stale name.
    const bundledStale =
      preferredBundled !== null && bundledList.length > 0 && bundledSpeaker === null
        ? preferredBundled
        : null;
    const bundledDefault = bundledDefaultSpeaker();
    if (
      cached !== null &&
      cached.state === state &&
      cached.messageId === messageId &&
      cached.availability === current &&
      cached.status === status &&
      cached.reading === reading &&
      cached.voices === voices &&
      cached.preferred === chosen &&
      cached.stale === stale &&
      cached.bundled === bundled &&
      cached.bundledVoices === bundledList &&
      cached.bundledDefaultSpeaker === bundledDefault &&
      cached.bundledSpeaker === bundledSpeaker &&
      cached.bundledStale === bundledStale &&
      cached.engineChoice === resolved.choice &&
      cached.enginePinned === resolved.pinned &&
      cached.engine === resolved.engine
    ) {
      return cached;
    }
    cached = {
      state,
      messageId,
      availability: current,
      status,
      reading,
      voices,
      preferred: chosen,
      stale,
      bundled,
      bundledVoices: bundledList,
      bundledDefaultSpeaker: bundledDefault,
      bundledSpeaker,
      bundledStale,
      engineChoice: resolved.choice,
      enginePinned: resolved.pinned,
      engine: resolved.engine
    };
    return cached;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    subscribe,
    snapshot,
    speak,
    stop,
    refresh,
    setPreferredVoice,
    setPreferredEngine,
    setPreferredBundledVoice,
    preview
  };
}

/** `canceled` (Chrome, Safari) and `interrupted` (Chrome) are both our own doing. */
function isCancellation(event: { readonly error?: string } | undefined): boolean {
  const reason = event?.error ?? "";
  return reason === "canceled" || reason === "cancelled" || reason === "interrupted";
}

/**
 * The platform's synthesiser, or `null` when this build has none.
 *
 * Resolved through `globalThis` on every call: the Tauri shell and a mobile
 * WebView do not all provide one, and a page can be running where the global is
 * absent without any of this module's callers knowing.
 */
function browserSynth(): ReadAloudSynth | null {
  const scope = globalThis as {
    readonly speechSynthesis?: SpeechSynthesis;
    readonly SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
  };
  if (scope.speechSynthesis === undefined || typeof scope.speechSynthesis.speak !== "function") {
    return null;
  }
  if (typeof scope.SpeechSynthesisUtterance !== "function") return null;

  // The wrapper is cached for the life of the page, so it reads the globals at
  // call time rather than closing over them; a test or a shell that replaces
  // the platform object then reaches the current one.
  const synthesis = (): SpeechSynthesis | undefined => scope.speechSynthesis;
  const Utterance = (): typeof SpeechSynthesisUtterance | undefined =>
    scope.SpeechSynthesisUtterance;

  return {
    createUtterance(text) {
      const Constructor = Utterance();
      if (Constructor === undefined) throw new Error("speech unavailable");
      return new Constructor(text) as unknown as ReadAloudUtteranceLike;
    },
    speak(utterance) {
      synthesis()?.speak(utterance as unknown as SpeechSynthesisUtterance);
    },
    cancel() {
      synthesis()?.cancel();
    },
    getVoices() {
      return synthesis()?.getVoices() ?? [];
    },
    onVoicesChanged(listener) {
      const target = synthesis();
      target?.addEventListener("voiceschanged", listener);
      return () => target?.removeEventListener("voiceschanged", listener);
    }
  };
}

/**
 * The realm's synthesiser, resolved once. Android's WebView has no
 * `speechSynthesis`, so the native engine is preferred there; every other
 * realm has no native engine and keeps the browser mechanism unchanged.
 *
 * A later call must return the same object: the adapter's generation counter
 * only suppresses a stopped utterance when `speak` and `cancel` reach the same
 * instance. A first call before platform detection settles returns `null` and
 * is not cached, so the next call can still resolve the native engine.
 */
export function createPlatformSynth(
  native: () => ReadAloudSynth | null = nativeTtsSynth,
  browser: () => ReadAloudSynth | null = browserSynth
): () => ReadAloudSynth | null {
  let cached: ReadAloudSynth | null = null;
  return () => {
    if (cached !== null) return cached;
    cached = native() ?? browser();
    return cached;
  };
}

/**
 * The bundled engine's adapter, where the platform module says this build ships
 * it.
 *
 * Desktop is the only build with the Kokoro model, so the browser and the phone
 * shells resolve `null` and keep their platform read-aloud exactly as it was.
 * A shell that has not finished detecting its platform is asked one more time,
 * then treated as having no bundled engine rather than retrying on every
 * snapshot.
 */
export function createDesktopSpeech(
  supported: () => boolean | null = supportsBundledSpeech,
  output: () => SpeechOutput | null = () => createSpeechOutput()
): () => SpeechOutput | null {
  let resolved = false;
  let attempts = 0;
  let cached: SpeechOutput | null = null;
  return () => {
    if (resolved) return cached;

    let answer: boolean | null;
    try {
      answer = supported();
    } catch {
      answer = null;
    }
    if (answer === null) {
      // Platform detection has not settled yet. Retry once on the next call; a
      // shell that still cannot answer is treated as having no bundled engine,
      // so the per-snapshot path stops asking.
      attempts += 1;
      if (attempts > 1) resolved = true;
      return null;
    }

    resolved = true;
    if (!answer) return null;
    try {
      cached = output();
    } catch {
      cached = null;
    }
    return cached;
  };
}

/**
 * The one engine for the page. There is one speech queue per document, so a
 * second reply cannot read over the first and a send can silence whatever is
 * playing without knowing which turn started it. The stored voice and engine
 * are read at construction so the first reply already uses the choices from
 * last time.
 */
export const readAloud: ReadAloudEngine = createReadAloud(
  createPlatformSynth(),
  () => readPreferences().readAloudVoice,
  {
    speech: createDesktopSpeech(),
    readEngine: () => readPreferences().readAloudEngine,
    readSpeaker: () => storedBundledVoice()
  }
);

/**
 * Stops whatever is being read aloud. A no-op where there is no synthesiser and
 * where nothing is speaking, so a caller never has to ask first.
 */
export function stopReadAloud(): void {
  readAloud.stop();
}

/**
 * The line a live region carries for read-aloud. It changes when the state, the
 * last outcome, or the message being read changes — the opening words are part
 * of the start line for exactly that last case — and not once per utterance, so
 * a long reply does not fire a screen reader on every sentence.
 */
export function readAloudAnnouncement(
  snapshot: Pick<ReadAloudSnapshot, "state" | "status" | "availability" | "reading">
): string {
  if (snapshot.state === "speaking") {
    // The opening is what makes a switch audible. "Reading this message aloud."
    // is the same string for every message, so a reader who starts a second one
    // would hear nothing new at all.
    return snapshot.reading === null || snapshot.reading === ""
      ? "Reading this message aloud."
      : `Reading this message aloud: “${snapshot.reading}”`;
  }
  if (snapshot.status === "stopped") return "Stopped reading.";
  if (snapshot.status === "plan-required") return "Voice comes with Pro.";
  if (snapshot.status === "entitlement") {
    return "This account is not entitled to read messages aloud.";
  }
  if (snapshot.status === "unavailable") {
    return "Cottage couldn't read this message aloud right now. Try again.";
  }
  if (snapshot.status === "empty") return "There is nothing in this message to read aloud.";
  if (snapshot.status !== "failed") return "";
  if (snapshot.availability === "unsupported") {
    return "Cottage could not read this aloud: this platform has no speech built in.";
  }
  if (snapshot.availability === "no-local-voice") {
    return "Cottage could not read this aloud: this device reports no voice that runs without sending the text away.";
  }
  return "Cottage could not read this message aloud.";
}

export interface ReadAloudHandle {
  readonly availability: ReadAloudAvailability;
  readonly announcement: string;
  /** The reply currently being read, so its own control shows its state. */
  readonly speakingId: string | null;
  /** The local voices, best first, for the picker. Empty until announced. */
  readonly voices: readonly ReadAloudVoiceLike[];
  /** The voice name in effect, or `null` for the automatic choice. */
  readonly preferred: string | null;
  /** A stored voice this device no longer offers, so the reader can be told. */
  readonly stale: string | null;
  /** Whether this build ships the bundled engine, and what it reports. */
  readonly bundled: ReadAloudBundledState;
  /** The bundled voices this build ships, in index order. */
  readonly bundledVoices: readonly SpeechVoice[];
  /** The index a bundled reply uses when nobody has chosen a voice. */
  readonly bundledDefaultSpeaker: number;
  /** The bundled voice in effect, or `null` for the default. */
  readonly bundledSpeaker: number | null;
  /** A stored bundled name this build no longer ships, so the reader can be told. */
  readonly bundledStale: string | null;
  /** The engine choice in effect; an unhonourable pin reads as `automatic`. */
  readonly engineChoice: ReadAloudEngineChoice;
  /** The stored pin this build cannot honour, or `null`. */
  readonly enginePinned: ReadAloudEngineChoice | null;
  /** The engine the current or next reply uses. */
  readonly engine: ReadAloudVoiceEngine;
  speak(messageId: string, text: string): void;
  stop(): void;
  chooseVoice(name: string | null): void;
  chooseEngine(choice: ReadAloudEngineChoice): void;
  chooseBundledVoice(name: string | null): void;
  previewVoice(name: string | null): boolean;
}

/**
 * Binds one engine to a component. The engine is the default singleton because
 * read-aloud is a page-wide resource; a test passes its own.
 */
export function useReadAloud(engine: ReadAloudEngine = readAloud): ReadAloudHandle {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.snapshot, engine.snapshot);

  // A browser that fills its voice list after the first render comes alive
  // here, so the control does not stay disabled for the life of the page.
  useEffect(() => {
    engine.refresh();
  }, [engine, snapshot.availability]);

  // Read-aloud is a foreground aid: a hidden page or a page being unloaded
  // stops the queue, so the platform engine cannot keep reading the next
  // segment after the app leaves the screen.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const stopHidden = (): void => {
      if (document.visibilityState === "hidden") engine.stop();
    };
    const stopPage = (): void => engine.stop();
    const scope = globalThis as {
      readonly addEventListener?: (type: string, listener: () => void) => void;
      readonly removeEventListener?: (type: string, listener: () => void) => void;
    };
    document.addEventListener("visibilitychange", stopHidden);
    scope.addEventListener?.("pagehide", stopPage);
    return () => {
      document.removeEventListener("visibilitychange", stopHidden);
      scope.removeEventListener?.("pagehide", stopPage);
    };
  }, [engine]);

  const {
    availability,
    messageId,
    state,
    status,
    reading,
    voices,
    preferred,
    stale,
    bundled,
    bundledVoices,
    bundledDefaultSpeaker,
    bundledSpeaker,
    bundledStale,
    engineChoice,
    enginePinned,
    engine: engineName
  } = snapshot;

  return useMemo(
    () => ({
      availability,
      announcement: readAloudAnnouncement({ availability, state, status, reading }),
      speakingId: state === "speaking" ? messageId : null,
      voices,
      preferred,
      stale,
      bundled,
      bundledVoices,
      bundledDefaultSpeaker,
      bundledSpeaker,
      bundledStale,
      engineChoice,
      enginePinned,
      engine: engineName,
      speak: (id: string, text: string) => engine.speak({ messageId: id, text }),
      stop: () => engine.stop(),
      chooseVoice: (name: string | null) => engine.setPreferredVoice(name),
      chooseEngine: (choice: ReadAloudEngineChoice) => engine.setPreferredEngine(choice),
      chooseBundledVoice: (name: string | null) => engine.setPreferredBundledVoice(name),
      previewVoice: (name: string | null) => engine.preview(name)
    }),
    [
      engine,
      availability,
      messageId,
      state,
      status,
      reading,
      voices,
      preferred,
      stale,
      bundled,
      bundledVoices,
      bundledDefaultSpeaker,
      bundledSpeaker,
      bundledStale,
      engineChoice,
      enginePinned,
      engineName
    ]
  );
}
