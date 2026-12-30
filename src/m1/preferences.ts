/**
 * Display preferences that belong to this device.
 *
 * One namespaced record holds the display preferences, tagged with a schema
 * version so a later shape can be told apart from this one. The rail keeps its
 * own layout keys beside it — `cottage.m1.sidebar-width` and
 * `cottage.m1.sidebar-collapsed` — because a pixel width and a collapsed flag
 * are not part of the display record. Nothing here syncs, reaches Evolu, or is
 * written to a relay: how large the text is on this screen is a fact about this
 * screen, not about the account. Another device keeps its own size, and signing
 * out leaves it alone, because it is not part of the account's data.
 *
 * Anything unreadable — a blocked store, broken JSON, an unknown schema, a
 * value outside the allowed set — reads as the shipped defaults. A preference
 * must never stop the app from starting or a message from being sent.
 */

/** The one key this module owns. The suffix is the schema, mirrored in the record. */
export const M1_PREFERENCES_STORAGE_KEY = "cottage.m1.preferences.v1";

/** The record shape this module writes. Any other version is ignored. */
export const M1_PREFERENCES_SCHEMA = 1;

export const M1_TEXT_SIZES = ["standard", "large", "larger"] as const;

export type M1TextSize = (typeof M1_TEXT_SIZES)[number];

/**
 * Which engine reads a reply aloud. `automatic` prefers the bundled voice when
 * this build has it and it speaks the reply's language; `bundled`, `platform`
 * and `cloud` pin one engine. `cloud` is the sealed service, which synthesises
 * off-device and falls back to the bundle per sentence. A pin this build cannot
 * honour reads as `automatic` — it is never applied and never thrown away.
 */
export const M1_READ_ALOUD_ENGINES = ["automatic", "bundled", "platform", "cloud"] as const;

export type M1ReadAloudEngine = (typeof M1_READ_ALOUD_ENGINES)[number];

export interface M1Preferences {
  readonly schema: typeof M1_PREFERENCES_SCHEMA;
  readonly textSize: M1TextSize;
  /**
   * The read-aloud voice, by the exact name the platform reports, or `null` for
   * the automatic choice. It is a name rather than an index because a platform
   * reorders its voice list between launches. A name this device no longer
   * offers is ignored when reading, so a stale entry costs nothing.
   */
  readonly readAloudVoice: string | null;
  /**
   * The stored engine choice. A record from before the choice existed reads as
   * `automatic`, and an unreadable value costs the choice rather than the rest
   * of the record.
   */
  readonly readAloudEngine: M1ReadAloudEngine;
  /**
   * The bundled voice, by the preset name the engine reports. It is a name
   * rather than an index because the index is a fact about the shipped
   * `voices.bin`, and a name survives a release that reorders it. Absent, or
   * `null`, is the default voice; a name this build no longer ships is ignored
   * when reading, so a stale choice costs nothing.
   */
  readonly readAloudBundledVoice?: string | null;
  /**
   * Opens a trace's failed and denied rows when its list is expanded, instead
   * of leaving every row closed. The chip still folds the run either way: this
   * changes what is open, not whether the run is one line.
   */
  readonly showToolDetail: boolean;
}

export const DEFAULT_M1_PREFERENCES: M1Preferences = {
  schema: M1_PREFERENCES_SCHEMA,
  textSize: "standard",
  readAloudVoice: null,
  readAloudEngine: "automatic",
  showToolDetail: false
};

/** The longest voice name kept. Real names are a few words; this is a guard. */
const READ_ALOUD_VOICE_MAX = 120;

/**
 * The root font-size for each step.
 *
 * Every M1 type step is authored in `rem`, so the root font-size is the only
 * lever that moves all six at once without a rule in a stylesheet. Percentages,
 * not pixels: a reader who has already raised their browser's default keeps
 * that choice, and this scales from it rather than overriding it.
 *
 * The reading column is a fixed 600 px authored in `chat/M1Turn.tsx`, so a
 * larger step tightens the line measure instead of widening the column. That is
 * the useful direction — the six steps keep their relationships, and a longer
 * step moves a 15 px body closer to the 50–75 character target.
 */
const TEXT_SIZE_SCALE: Readonly<Record<M1TextSize, string>> = {
  standard: "100%",
  large: "106.25%",
  larger: "112.5%"
};

/** The root font-size a step resolves to, as a CSS percentage. */
export function textSizeScale(size: M1TextSize): string {
  return TEXT_SIZE_SCALE[size];
}

/** The only storage operations a preference needs. */
export type M1PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** The part of `document.documentElement` this module touches. */
export interface M1PreferenceRoot {
  readonly style: Pick<CSSStyleDeclaration, "fontSize">;
}

/** `localStorage`, or null when there is none and when reading it throws. */
function defaultStorage(): M1PreferenceStorage | null {
  try {
    return (globalThis as { readonly localStorage?: M1PreferenceStorage }).localStorage ?? null;
  } catch {
    // A blocked or disabled store can throw on access, not only on write.
    return null;
  }
}

/** The document root, or null outside a browser and when reading it throws. */
function defaultRoot(): M1PreferenceRoot | null {
  if (typeof document === "undefined") return null;

  try {
    return document.documentElement;
  } catch {
    return null;
  }
}

export function isTextSize(value: unknown): value is M1TextSize {
  return typeof value === "string" && (M1_TEXT_SIZES as readonly string[]).includes(value);
}

export function isReadAloudEngine(value: unknown): value is M1ReadAloudEngine {
  return typeof value === "string" && (M1_READ_ALOUD_ENGINES as readonly string[]).includes(value);
}

/** A stored voice name, or `null`. A name is opaque; only its shape is checked. */
function voiceNameFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name === "" || name.length > READ_ALOUD_VOICE_MAX) return null;
  return name;
}

/** What one write stores. The engine and bundled voice are absent at their defaults. */
interface StoredM1Preferences {
  readonly schema: typeof M1_PREFERENCES_SCHEMA;
  readonly textSize: M1TextSize;
  readonly readAloudVoice: string | null;
  readonly readAloudEngine?: M1ReadAloudEngine;
  readonly readAloudBundledVoice?: string;
  readonly showToolDetail: boolean;
}

/**
 * One canonical record. A write can only ever produce the shipped shape, so a
 * caller cannot smuggle an unknown key into the store. A switch is on only when
 * it is exactly `true`: anything else is the shipped off state.
 *
 * The engine choice is the exception to "write every field": `automatic` is the
 * default, so a record that never leaves it keeps the bytes a build without the
 * choice wrote. A field that is present therefore means a deliberate pin.
 */
function normalise(next: M1Preferences): StoredM1Preferences {
  const engine = isReadAloudEngine(next.readAloudEngine) ? next.readAloudEngine : "automatic";
  const bundledVoice = voiceNameFrom(next.readAloudBundledVoice);
  return {
    schema: M1_PREFERENCES_SCHEMA,
    textSize: isTextSize(next.textSize) ? next.textSize : DEFAULT_M1_PREFERENCES.textSize,
    readAloudVoice: voiceNameFrom(next.readAloudVoice),
    ...(engine === "automatic" ? {} : { readAloudEngine: engine }),
    // The default voice is the absence of a choice, so it costs no bytes.
    ...(bundledVoice === null ? {} : { readAloudBundledVoice: bundledVoice }),
    showToolDetail: next.showToolDetail === true
  };
}

/**
 * Reads one stored record, or the defaults.
 *
 * A record from a future schema is not interpreted: this build cannot know
 * what its fields mean, and guessing would silently apply a value the user did
 * not choose here.
 */
function preferencesFrom(parsed: unknown): M1Preferences {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_M1_PREFERENCES;
  }

  const record = parsed as {
    readonly schema?: unknown;
    readonly textSize?: unknown;
    readonly readAloudVoice?: unknown;
    readonly readAloudEngine?: unknown;
    readonly readAloudBundledVoice?: unknown;
    readonly showToolDetail?: unknown;
  };
  if (record.schema !== M1_PREFERENCES_SCHEMA) return DEFAULT_M1_PREFERENCES;
  if (!isTextSize(record.textSize)) return DEFAULT_M1_PREFERENCES;

  // A bad voice name or engine costs that choice, not the text size: the fields
  // are read from one record but one is not evidence about another. The switch
  // was added without moving the schema, so a record that predates it reads it
  // as off instead of as unreadable.
  const bundledVoice = voiceNameFrom(record.readAloudBundledVoice);
  return {
    schema: M1_PREFERENCES_SCHEMA,
    textSize: record.textSize,
    readAloudVoice: voiceNameFrom(record.readAloudVoice),
    readAloudEngine: isReadAloudEngine(record.readAloudEngine)
      ? record.readAloudEngine
      : DEFAULT_M1_PREFERENCES.readAloudEngine,
    ...(bundledVoice === null ? {} : { readAloudBundledVoice: bundledVoice }),
    showToolDetail: record.showToolDetail === true
  };
}

/** The stored preferences, falling back to the defaults for anything unreadable. */
export function readPreferences(
  storage: M1PreferenceStorage | null = defaultStorage()
): M1Preferences {
  if (storage === null) return DEFAULT_M1_PREFERENCES;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_PREFERENCES_STORAGE_KEY);
  } catch {
    return DEFAULT_M1_PREFERENCES;
  }
  if (raw === null) return DEFAULT_M1_PREFERENCES;

  try {
    return preferencesFrom(JSON.parse(raw));
  } catch {
    return DEFAULT_M1_PREFERENCES;
  }
}

/**
 * Persists one record and reports whether it reached the store. A blocked
 * store, a quota error, or a missing store leaves the previous value in place;
 * the caller is expected to say so rather than claim a save that did not
 * happen.
 */
export function writePreferences(
  next: M1Preferences,
  storage: M1PreferenceStorage | null = defaultStorage()
): boolean {
  if (storage === null) return false;

  try {
    storage.setItem(M1_PREFERENCES_STORAGE_KEY, JSON.stringify(normalise(next)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies one step to the document root. The root font-size is the only lever:
 * every M1 type step is authored in `rem`, so nothing else has to be told
 * which step is in effect.
 */
export function applyTextSize(
  size: M1TextSize,
  root: M1PreferenceRoot | null = defaultRoot()
): boolean {
  if (root === null || !isTextSize(size)) return false;

  try {
    root.style.fontSize = TEXT_SIZE_SCALE[size];
    return true;
  } catch {
    return false;
  }
}

/** Reads and applies in one step; returns the size that is now in effect. */
export function applyStoredPreferences(
  storage: M1PreferenceStorage | null = defaultStorage(),
  root: M1PreferenceRoot | null = defaultRoot()
): M1TextSize {
  const { textSize } = readPreferences(storage);
  applyTextSize(textSize, root);
  return textSize;
}

/**
 * Applied while this module is evaluated, before React paints.
 *
 * The settings sheet imports this module and `M1Chat` imports the sheet, so it
 * runs once as the M1 chunk loads — early enough that a reader who chose a
 * larger step never sees the standard one first. It is deliberately here rather
 * than in a startup file the M1 entry shares with the legacy app: the legacy
 * entry never imports this chunk, so its pages keep their own type.
 */
applyStoredPreferences();
