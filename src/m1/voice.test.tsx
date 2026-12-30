import { afterEach, describe, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import type { SpeechOutput, SpeechSpeakOptions } from "@/ports/speech";
import {
  READ_ALOUD_ANNOUNCEMENT_MAX,
  READ_ALOUD_PREVIEW_TEXT,
  READ_ALOUD_RATE,
  READ_ALOUD_SEGMENT_MAX,
  READ_ALOUD_TEXT_MAX,
  bundledSpeechSupports,
  chooseReadAloudEngine,
  chooseReadAloudVoice,
  createReadAloud as createEngine,
  createDesktopSpeech,
  findReadAloudVoice,
  rankReadAloudVoices,
  readableSpeech,
  readAloudAnnouncement,
  readAloudVoiceScore,
  speechSegments,
  stopReadAloud,
  useReadAloud,
  type ReadAloudBundledState,
  type ReadAloudEngineChoice,
  type ReadAloudSynth,
  type ReadAloudUtteranceLike,
  type ReadAloudVoiceLike
} from "./voice";
import { M1_PROXY_URL } from "./config";

const engines: { stop(): void }[] = [];

function createReadAloud(
  ...args: Parameters<typeof createEngine>
): ReturnType<typeof createEngine> {
  const engine = createEngine(...args);
  engines.push(engine);
  return engine;
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

const LOCAL_EN: ReadAloudVoiceLike = { name: "Local English", lang: "en-US", localService: true };
const LOCAL_GB: ReadAloudVoiceLike = { name: "Local British", lang: "en-GB", localService: true };
const REMOTE: ReadAloudVoiceLike = { name: "Cloud voice", lang: "en-US", localService: false };

/**
 * A stand-in for the platform speech queue: it records what was spoken and
 * lets a test finish or fail one utterance by hand, which is what a real
 * synthesiser does on its own clock.
 */
function fakeSynth(voices: readonly ReadAloudVoiceLike[]) {
  let available = voices;
  let cancels = 0;
  let attached = 0;
  let listener: (() => void) | null = null;
  const spoken: ReadAloudUtteranceLike[] = [];

  const synth: ReadAloudSynth = {
    createUtterance(text) {
      return { text, lang: "", voice: null, rate: 0, onend: null, onerror: null };
    },
    speak(utterance) {
      spoken.push(utterance);
    },
    cancel() {
      cancels += 1;
    },
    getVoices() {
      return available;
    },
    onVoicesChanged(next) {
      attached += 1;
      listener = next;
      return () => {
        listener = null;
      };
    }
  };

  return {
    synth,
    spoken,
    cancels: () => cancels,
    attachments: () => attached,
    /** What the last spoken utterance carried. */
    last: () => spoken[spoken.length - 1],
    finish(index = spoken.length - 1) {
      spoken[index]?.onend?.();
    },
    failWith(reason: string, index = spoken.length - 1) {
      spoken[index]?.onerror?.({ error: reason });
    },
    /** A browser filling its voice list after the first render. */
    announce(next: readonly ReadAloudVoiceLike[]) {
      available = next;
      listener?.();
    },
    hasListener: () => listener !== null
  };
}

describe("readableSpeech", () => {
  test("drops a fenced code block and keeps the prose around it", () => {
    const markdown = "Before the code.\n\n```ts\nconst x = 1;\n```\n\nAfter the code.";
    expect(readableSpeech(markdown)).toBe("Before the code.\nAfter the code.");
  });

  test("drops an unterminated fence and everything after it", () => {
    const markdown = "Read this.\n\n```\nhalf a block";
    expect(readableSpeech(markdown)).toBe("Read this.");
  });

  test("keeps inline code, which is usually the word worth hearing", () => {
    expect(readableSpeech("Send `max_tokens` with the request.")).toBe(
      "Send max_tokens with the request."
    );
  });

  test("reads an image by its description and a link by its text, never a URL", () => {
    const markdown =
      "See ![the seal](https://example.test/a.png) at [the notice](https://example.test/b).";
    expect(readableSpeech(markdown)).toBe("See the seal at the notice.");
  });

  test("reads a link whose URL contains a balanced pair of parentheses", () => {
    // Wikipedia is the ordinary case: dropping at the first `)` left a stray.
    expect(readableSpeech("As [the wiki](https://en.wikipedia.org/wiki/Foo_(bar)) says.")).toBe(
      "As the wiki says."
    );
    expect(readableSpeech("![a diagram](https://example.test/a_(b).png) follows.")).toBe(
      "a diagram follows."
    );
  });

  test("removes headings, quote marks and list markers", () => {
    const markdown = "## Summary\n\n> A quote.\n\n- first item\n- second item\n\n1. numbered";
    expect(readableSpeech(markdown)).toBe("Summary\nA quote.\nfirst item\nsecond item\nnumbered");
  });

  test("reads a table row as its cells", () => {
    const markdown = "| Name | Cost |\n| --- | --- |\n| Copy | Free |";
    expect(readableSpeech(markdown)).toBe("Name, Cost\nCopy, Free");
  });

  test("reduces emphasis and leaves an underscore inside a word alone", () => {
    const markdown = "This is **important**, *quiet*, and stays snake_case_name.";
    expect(readableSpeech(markdown)).toBe("This is important, quiet, and stays snake_case_name.");
  });

  test("does not treat a stray asterisk as emphasis", () => {
    expect(readableSpeech("2 * 3 * 4 equals 24")).toBe("2 * 3 * 4 equals 24");
  });

  test("decodes the entities a reply actually carries", () => {
    expect(readableSpeech("Tom &amp; Jerry &lt;3 &quot;quoted&quot;")).toBe(
      'Tom & Jerry <3 "quoted"'
    );
  });

  test("drops a horizontal rule and strips raw HTML", () => {
    expect(readableSpeech("above\n\n---\n\n<br>below")).toBe("above\nbelow");
  });

  test("caps a very long reply at a sentence boundary, not mid-word", () => {
    const sentence = "A sentence that is repeated to fill the ceiling. ";
    const markdown = sentence.repeat(Math.ceil(READ_ALOUD_TEXT_MAX / sentence.length) + 20);
    const trimmed = readableSpeech(markdown);

    expect(trimmed.length).toBeLessThanOrEqual(READ_ALOUD_TEXT_MAX);
    expect(trimmed.endsWith(".")).toBe(true);
  });
});

describe("speechSegments", () => {
  test("splits on sentence boundaries and keeps the punctuation", () => {
    expect(speechSegments("One. Two! Three?")).toEqual(["One.", "Two!", "Three?"]);
  });

  test("does not split a decimal or a version", () => {
    expect(speechSegments("Pi is 3.14 and the build is v1.2.0 today.")).toEqual([
      "Pi is 3.14 and the build is v1.2.0 today."
    ]);
  });

  test("treats each line as its own spoken unit", () => {
    expect(speechSegments("First line\nSecond line")).toEqual(["First line", "Second line"]);
  });

  test("wraps a sentence longer than one utterance and never emits an empty piece", () => {
    const long = `${"word ".repeat(120).trim()}.`;
    const pieces = speechSegments(long, READ_ALOUD_SEGMENT_MAX);

    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(READ_ALOUD_SEGMENT_MAX);
      expect(piece).not.toBe("");
    }
    expect(pieces.join(" ")).toBe(long);
  });

  test("has nothing to say about whitespace and code alone", () => {
    expect(speechSegments(readableSpeech("```\nconst x = 1;\n```"))).toEqual([]);
  });
});

describe("chooseReadAloudVoice", () => {
  test("prefers an exact language match", () => {
    expect(chooseReadAloudVoice([LOCAL_GB, LOCAL_EN], "en-US")?.name).toBe("Local English");
  });

  test("falls back to the same language in another region", () => {
    expect(chooseReadAloudVoice([LOCAL_GB], "en-US")?.name).toBe("Local British");
  });

  test("uses the platform default when no voice matches the language", () => {
    const french: ReadAloudVoiceLike = { name: "Local French", lang: "fr-FR", localService: true };
    const preferred: ReadAloudVoiceLike = {
      name: "Local Preferred",
      lang: "de-DE",
      localService: true,
      default: true
    };
    expect(chooseReadAloudVoice([french, preferred], "en-US")?.name).toBe("Local Preferred");
  });

  test("never returns a voice the platform synthesises elsewhere", () => {
    expect(chooseReadAloudVoice([REMOTE], "en-US")).toBeNull();
    expect(chooseReadAloudVoice([], "en-US")).toBeNull();
  });

  test("does not fall back to a cloud voice when only the local ones mismatch", () => {
    const onlyLocalIsFrench: ReadAloudVoiceLike = {
      name: "Local French",
      lang: "fr-FR",
      localService: true
    };
    expect(chooseReadAloudVoice([onlyLocalIsFrench, REMOTE], "en-US")?.name).toBe("Local French");
  });
});

describe("voice ranking", () => {
  // The order macOS actually reports, trimmed to the voices that matter here:
  // the first local en-US voice is Albert, and the novelty voices sit beside
  // the ordinary ones.
  const MAC_LIST: readonly ReadAloudVoiceLike[] = [
    { name: "Albert", lang: "en-US", localService: true },
    { name: "Bad News", lang: "en-US", localService: true },
    { name: "Bells", lang: "en-US", localService: true, default: true },
    { name: "Fred", lang: "en-US", localService: true },
    { name: "Samantha", lang: "en-US", localService: true },
    { name: "Zarvox", lang: "en-US", localService: true }
  ];

  test("picks a natural voice over the first match and the novelty voices", () => {
    expect(chooseReadAloudVoice(MAC_LIST, "en-US")?.name).toBe("Samantha");
  });

  test("puts a downloaded quality voice above a stock one", () => {
    const voices: readonly ReadAloudVoiceLike[] = [
      { name: "Samantha", lang: "en-US", localService: true },
      { name: "Samantha (Enhanced)", lang: "en-US", localService: true }
    ];
    expect(chooseReadAloudVoice(voices, "en-US")?.name).toBe("Samantha (Enhanced)");
  });

  test("ranks the novelty and legacy voices below an ordinary one", () => {
    const ordinary: ReadAloudVoiceLike = { name: "Some Voice", lang: "en-US", localService: true };
    expect(readAloudVoiceScore(MAC_LIST[1]!)).toBeLessThan(readAloudVoiceScore(ordinary));
    expect(readAloudVoiceScore(MAC_LIST[0]!)).toBeLessThan(readAloudVoiceScore(ordinary));
    expect(readAloudVoiceScore(MAC_LIST[5]!)).toBeLessThan(readAloudVoiceScore(MAC_LIST[0]!));
  });

  test("prefers the asked-for region between two natural voices", () => {
    const voices: readonly ReadAloudVoiceLike[] = [
      { name: "Daniel", lang: "en-GB", localService: true },
      { name: "Samantha", lang: "en-US", localService: true }
    ];
    expect(chooseReadAloudVoice(voices, "en-US")?.name).toBe("Samantha");
    expect(chooseReadAloudVoice(voices, "en-GB")?.name).toBe("Daniel");
  });

  test("the region the page asks for beats the system default in another region", () => {
    const voices: readonly ReadAloudVoiceLike[] = [
      { name: "Rishi", lang: "en-IN", localService: true, default: true },
      { name: "Samantha", lang: "en-US", localService: true }
    ];
    expect(chooseReadAloudVoice(voices, "en-US")?.name).toBe("Samantha");
    expect(chooseReadAloudVoice(voices, "en-IN")?.name).toBe("Rishi");
  });

  test("lists local voices only, best first", () => {
    const ranked = rankReadAloudVoices([...MAC_LIST, REMOTE], "en-US");
    expect(ranked.map((voice) => voice.name)).toEqual([
      "Samantha",
      "Albert",
      "Fred",
      "Bells",
      "Bad News",
      "Zarvox"
    ]);
  });

  test("a stored choice wins while the device still offers it", () => {
    expect(chooseReadAloudVoice(MAC_LIST, "en-US", "Fred")?.name).toBe("Fred");
  });

  test("a stored choice the device no longer offers falls back to automatic", () => {
    expect(chooseReadAloudVoice(MAC_LIST, "en-US", "Voice From Another Mac")?.name).toBe(
      "Samantha"
    );
    expect(findReadAloudVoice(MAC_LIST, "Voice From Another Mac")).toBeNull();
  });

  test("a stored name never promotes a remote voice", () => {
    const remoteNamed: ReadAloudVoiceLike = {
      name: "Cloud English",
      lang: "en-US",
      localService: false
    };
    expect(chooseReadAloudVoice([remoteNamed, ...MAC_LIST], "en-US", "Cloud English")?.name).toBe(
      "Samantha"
    );
  });

  test("admits the app voice, which is not a platform local report", () => {
    const app: ReadAloudVoiceLike = {
      name: "Cottage voice",
      lang: "en",
      localService: false,
      appVoice: true
    };
    // On Android the app voice is the sealed service: every sentence leaves the
    // device, so it is not local, but the gate admits it rather than refusing
    // the only voice the realm has.
    expect(rankReadAloudVoices([app], "en").map((voice) => voice.name)).toEqual(["Cottage voice"]);
    expect(chooseReadAloudVoice([app], "en")?.name).toBe("Cottage voice");
    expect(findReadAloudVoice([app], "Cottage voice")?.name).toBe("Cottage voice");
  });
});

describe("read aloud engine", () => {
  test("starts idle and available when the device has a local voice", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    expect(engine.snapshot()).toEqual({
      state: "idle",
      messageId: null,
      availability: "available",
      status: "idle",
      reading: null,
      voices: [LOCAL_EN],
      preferred: null,
      stale: null,
      bundled: { supported: false, available: false, reason: null },
      bundledVoices: [],
      bundledDefaultSpeaker: 0,
      bundledSpeaker: null,
      bundledStale: null,
      engineChoice: "automatic",
      enginePinned: null,
      engine: "platform"
    });
  });

  test("speaks the reply in segments on the on-device voice", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });

    expect(engine.snapshot()).toMatchObject({ state: "speaking", messageId: "reply-1" });
    expect(platform.spoken).toHaveLength(1);
    expect(platform.last()).toMatchObject({
      text: "One.",
      lang: "en-US",
      voice: LOCAL_EN,
      rate: READ_ALOUD_RATE
    });
  });

  test("chains the next segment when one ends, then returns to idle", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    platform.finish(0);

    expect(platform.spoken).toHaveLength(2);
    expect(platform.last()?.text).toBe("Two.");

    platform.finish(1);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "idle" });
  });

  test("announces the start once, not once per segment", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two. Three." });
    const started = readAloudAnnouncement(engine.snapshot());
    expect(started).toBe("Reading this message aloud: “One.”");

    platform.finish(0);
    platform.finish(1);
    expect(readAloudAnnouncement(engine.snapshot())).toBe(started);
  });

  test("starting another message announces it differently", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "The band sets the floor." });
    const first = readAloudAnnouncement(engine.snapshot());

    engine.speak({ messageId: "reply-2", text: "The title can wait six months." });
    const second = readAloudAnnouncement(engine.snapshot());

    expect(first).toContain("The band sets the floor.");
    expect(second).toContain("The title can wait six months.");
    expect(second).not.toBe(first);
  });

  test("the announcement's opening is bounded to one short clause", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);
    const long = `${"word ".repeat(40).trim()}.`;

    engine.speak({ messageId: "reply-1", text: long });
    const announcement = readAloudAnnouncement(engine.snapshot());
    const opening = engine.snapshot().reading ?? "";

    expect(opening.length).toBeLessThanOrEqual(READ_ALOUD_ANNOUNCEMENT_MAX + 1);
    expect(opening.endsWith("…")).toBe(true);
    expect(announcement).toContain(opening);
  });

  test("stops on request and says so", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    engine.stop();

    expect(platform.cancels()).toBeGreaterThan(0);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "stopped" });
    expect(readAloudAnnouncement(engine.snapshot())).toBe("Stopped reading.");
  });

  test("a late finish from a stopped utterance cannot restart the queue", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    engine.stop();
    platform.finish(0);

    expect(platform.spoken).toHaveLength(1);
    expect(engine.snapshot().state).toBe("idle");
  });

  test("a second reply takes over from the first", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "First reply." });
    engine.speak({ messageId: "reply-2", text: "Second reply." });

    expect(engine.snapshot().messageId).toBe("reply-2");
    expect(platform.last()?.text).toBe("Second reply.");

    platform.finish(0);
    expect(platform.spoken).toHaveLength(2);
    expect(engine.snapshot().messageId).toBe("reply-2");
  });

  test("a device with only cloud voices reads nothing and says why", () => {
    const platform = fakeSynth([REMOTE]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "A confidential reply." });

    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "failed" });
    expect(readAloudAnnouncement(engine.snapshot())).toContain("without sending the text away");
  });

  test("a platform with no synthesiser is unsupported, and speaking is a no-op", () => {
    const engine = createReadAloud(() => null);

    expect(engine.snapshot().availability).toBe("unsupported");
    engine.speak({ messageId: "reply-1", text: "Anything." });
    expect(engine.snapshot().state).toBe("idle");
    expect(readAloudAnnouncement(engine.snapshot())).toContain("no speech built in");
  });

  test("an empty voice list is pending until the platform settles it", () => {
    const platform = fakeSynth([]);
    const engine = createReadAloud(() => platform.synth);

    engine.refresh();
    expect(engine.snapshot().availability).toBe("pending");

    platform.announce([REMOTE]);
    expect(engine.snapshot().availability).toBe("no-local-voice");

    platform.announce([LOCAL_EN]);
    expect(engine.snapshot().availability).toBe("available");
  });

  test("refresh settles a voice list that arrived without an event", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.refresh();
    expect(engine.snapshot().availability).toBe("available");

    // A platform that reported voices and still fires the event changes nothing.
    platform.announce([LOCAL_EN]);
    expect(engine.snapshot().availability).toBe("available");
  });

  test("a platform cancellation ends the queue instead of claiming to read", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    platform.failWith("canceled", 0);

    expect(engine.snapshot()).toMatchObject({
      state: "idle",
      status: "stopped",
      messageId: null
    });
  });

  test("an interrupted platform event also ends the queue", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    platform.failWith("interrupted", 0);

    expect(engine.snapshot()).toMatchObject({
      state: "idle",
      status: "stopped",
      messageId: null
    });
  });

  test("a real synthesis failure is reported", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    platform.failWith("synthesis-failed", 0);

    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "failed" });
    expect(readAloudAnnouncement(engine.snapshot())).toBe(
      "Cottage could not read this message aloud."
    );
  });

  test("a reply with nothing readable says so instead of speaking silence", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "```\nonly code\n```" });

    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot().status).toBe("empty");
    expect(readAloudAnnouncement(engine.snapshot())).toBe(
      "There is nothing in this message to read aloud."
    );
  });

  test("the snapshot keeps its identity while nothing has changed", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    expect(engine.snapshot()).toBe(engine.snapshot());

    engine.speak({ messageId: "reply-1", text: "One." });
    const speaking = engine.snapshot();
    expect(engine.snapshot()).toBe(speaking);
  });

  test("listens for the platform voice list once, not once per call", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.refresh();
    engine.refresh();
    engine.speak({ messageId: "reply-1", text: "One." });

    expect(platform.hasListener()).toBe(true);
    expect(platform.attachments()).toBe(1);
  });

  test("reads with the voice the reader chose, not the ranked one", () => {
    // The ranked voice is the one that matches the page language, which is why
    // the choice has to be passed in and not merely displayed.
    const platform = fakeSynth([LOCAL_EN, LOCAL_GB]);
    const engine = createReadAloud(() => platform.synth);

    engine.setPreferredVoice("Local British");
    engine.speak({ messageId: "reply-1", text: "One." });

    expect(platform.last()?.voice).toEqual(LOCAL_GB);
    expect(platform.last()?.lang).toBe("en-GB");
    expect(engine.snapshot().preferred).toBe("Local British");
  });

  test("a stored voice is picked up when the engine is built", () => {
    const platform = fakeSynth([LOCAL_EN, LOCAL_GB]);
    const engine = createReadAloud(
      () => platform.synth,
      () => "Local British"
    );

    expect(engine.snapshot().preferred).toBe("Local British");

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.voice).toEqual(LOCAL_GB);
  });

  test("the reader's choice beats a voice the ranking prefers", () => {
    const samantha: ReadAloudVoiceLike = { name: "Samantha", lang: "en-US", localService: true };
    const albert: ReadAloudVoiceLike = { name: "Albert", lang: "en-US", localService: true };
    const platform = fakeSynth([samantha, albert]);
    const engine = createReadAloud(
      () => platform.synth,
      () => "Albert"
    );

    // A legacy compact voice ranks below a natural-sounding one.
    expect(engine.snapshot().voices[0]).toEqual(samantha);

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.voice).toEqual(albert);
  });

  test("a stored remote name never speaks remotely", () => {
    const platform = fakeSynth([REMOTE, LOCAL_EN]);
    const engine = createReadAloud(
      () => platform.synth,
      () => REMOTE.name
    );

    expect(engine.snapshot().preferred).toBeNull();

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.voice).toEqual(LOCAL_EN);
  });

  test("a platform voice change re-ranks the list the control shows", () => {
    const zoe: ReadAloudVoiceLike = {
      name: "Zoe",
      lang: "en-US",
      localService: true,
      default: true
    };
    const samantha: ReadAloudVoiceLike = { name: "Samantha", lang: "en-US", localService: true };
    const platform = fakeSynth([zoe, samantha]);
    const engine = createReadAloud(() => platform.synth);

    engine.refresh();
    expect(engine.snapshot().voices[0]).toEqual(zoe);

    // Same names, same order, same languages; only the platform's default
    // moved. A contents key cannot see that, so the event has to re-rank.
    const nextSamantha: ReadAloudVoiceLike = { ...samantha, default: true };
    platform.announce([{ name: "Zoe", lang: "en-US", localService: true }, nextSamantha]);

    expect(engine.snapshot().voices[0]).toEqual(nextSamantha);
  });

  test("a fresh array of equal contents does not churn the snapshot", () => {
    const voices = [LOCAL_EN];
    const synth: ReadAloudSynth = {
      createUtterance: (text) => ({
        text,
        lang: "",
        voice: null,
        rate: 0,
        onend: null,
        onerror: null
      }),
      speak: () => {},
      cancel: () => {},
      getVoices: () => voices.map((voice) => ({ ...voice }))
    };
    const engine = createReadAloud(() => synth);

    const first = engine.snapshot();
    // Chrome may hand back a new array on every call; equal contents must still
    // be one snapshot, or every subscribed row re-renders on every read.
    expect(engine.snapshot()).toBe(first);
    expect(engine.snapshot().voices).toBe(first.voices);
  });

  test("a stored voice this device no longer has reads as automatic", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(
      () => platform.synth,
      () => "Voice From Another Mac"
    );

    expect(engine.snapshot().preferred).toBeNull();
    // The name is still reported, so a control can say why Automatic is in use.
    expect(engine.snapshot().stale).toBe("Voice From Another Mac");
    expect(engine.snapshot().voices).toEqual([LOCAL_EN]);

    engine.setPreferredVoice(null);
    expect(engine.snapshot().stale).toBeNull();
  });

  test("previewing speaks one sample and leaves the engine idle", () => {
    const chosen: ReadAloudVoiceLike = { name: "Daniel", lang: "en-GB", localService: true };
    const platform = fakeSynth([LOCAL_EN, chosen]);
    const engine = createReadAloud(() => platform.synth);

    expect(engine.preview("Daniel")).toBe(true);
    expect(platform.spoken).toHaveLength(1);
    expect(platform.last()).toMatchObject({
      text: READ_ALOUD_PREVIEW_TEXT,
      voice: chosen,
      lang: "en-GB"
    });
    expect(engine.snapshot().state).toBe("idle");
  });

  test("previewing silences a reply instead of talking over it", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    expect(engine.snapshot().state).toBe("speaking");

    engine.preview(null);

    expect(platform.cancels()).toBeGreaterThan(0);
    expect(engine.snapshot().state).toBe("idle");
    expect(platform.last()?.text).toBe(READ_ALOUD_PREVIEW_TEXT);
  });

  test("previewing with no usable voice speaks nothing", () => {
    const platform = fakeSynth([REMOTE]);
    const engine = createReadAloud(() => platform.synth);

    expect(engine.preview(null)).toBe(false);
    expect(platform.spoken).toHaveLength(0);
    expect(createReadAloud(() => null).preview(null)).toBe(false);
  });

  test("previewing a remote name falls back to a local voice", () => {
    const platform = fakeSynth([REMOTE, LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    expect(engine.preview(REMOTE.name)).toBe(true);
    expect(platform.last()?.voice).toEqual(LOCAL_EN);
  });

  test("previewing mid-reply announces the stop and cannot restart the reply", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    engine.preview(null);

    // The reply stopped, so the live region must say so even though the sample
    // itself announces nothing.
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });
    expect(platform.spoken).toHaveLength(2);

    // The cancelled reply's late end callback must not restart its queue.
    platform.finish(0);
    expect(platform.spoken).toHaveLength(2);

    engine.speak({ messageId: "reply-2", text: "One. Two." });
    expect(platform.last()?.text).toBe("One.");
  });

  test("stopping while idle silences a preview sample", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);

    engine.preview(null);
    const silenced = platform.cancels();

    engine.stop();

    expect(platform.cancels()).toBe(silenced + 1);
  });
});

describe("useReadAloud", () => {
  test("a control sees the engine's state and can stop it", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);
    const seen: string[] = [];

    function Control() {
      const handle = useReadAloud(engine);
      seen.push(`${handle.availability}:${handle.speakingId ?? "none"}:${handle.announcement}`);
      return null;
    }

    let renderer: ReturnType<typeof create> | null = null;
    act(() => {
      renderer = create(<Control />);
    });

    expect(seen[seen.length - 1]).toBe("available:none:");

    act(() => {
      engine.speak({ messageId: "reply-1", text: "One. Two." });
    });

    expect(seen[seen.length - 1]).toBe("available:reply-1:Reading this message aloud: “One.”");

    act(() => {
      engine.stop();
    });
    expect(seen[seen.length - 1]).toBe("available:none:Stopped reading.");

    act(() => {
      renderer?.unmount();
    });
  });

  test("a hidden page stops the queue instead of reading the next segment", () => {
    const platform = fakeSynth([LOCAL_EN]);
    const engine = createReadAloud(() => platform.synth);
    const documentListeners = new Map<string, () => void>();
    const pageListeners = new Map<string, () => void>();
    const scope = globalThis as {
      document?: unknown;
      addEventListener?: (type: string, listener: () => void) => void;
      removeEventListener?: (type: string, listener: () => void) => void;
    };
    const previousDocument = scope.document;
    const previousAdd = scope.addEventListener;
    const previousRemove = scope.removeEventListener;
    const fakeDocument = {
      visibilityState: "visible",
      addEventListener: (type: string, listener: () => void) => {
        documentListeners.set(type, listener);
      },
      removeEventListener: (type: string) => {
        documentListeners.delete(type);
      }
    };
    scope.document = fakeDocument;
    scope.addEventListener = (type, listener) => {
      pageListeners.set(type, listener);
    };
    scope.removeEventListener = (type) => {
      pageListeners.delete(type);
    };

    function Control() {
      useReadAloud(engine);
      return null;
    }

    let renderer: ReturnType<typeof create> | null = null;
    try {
      act(() => {
        renderer = create(<Control />);
      });
      act(() => {
        engine.speak({ messageId: "reply-1", text: "One. Two. Three." });
      });
      expect(engine.snapshot().state).toBe("speaking");

      act(() => {
        fakeDocument.visibilityState = "hidden";
        documentListeners.get("visibilitychange")?.();
      });

      expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });
    } finally {
      act(() => {
        renderer?.unmount();
      });
      scope.document = previousDocument;
      scope.addEventListener = previousAdd;
      scope.removeEventListener = previousRemove;
    }
  });
});

describe("the page-wide engine", () => {
  test("stopping with no speech synthesiser installed is a no-op", () => {
    expect(() => stopReadAloud()).not.toThrow();
  });
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const LOCAL_DE: ReadAloudVoiceLike = { name: "Local German", lang: "de-DE", localService: true };

function bundledState(
  available: boolean | null,
  reason: string | null = null,
  supported = true
): ReadAloudBundledState {
  return { supported, available, reason };
}

/**
 * A stand-in for the bundled engine. It speaks the whole reply in one call and
 * holds the promise open until the test ends it, so the queue is observable.
 */
function fakeBundled(
  answer: { available: boolean; reason: string | null } = {
    available: true,
    reason: null
  }
) {
  const calls: (readonly string[])[] = [];
  let stops = 0;
  let finish: (() => void) | null = null;
  let reject: ((error: Error) => void) | null = null;

  const output: SpeechOutput = {
    availability: async () => answer,
    speak: (segments) =>
      new Promise<void>((resolve, rejectPromise) => {
        calls.push(segments);
        finish = resolve;
        reject = rejectPromise;
      }),
    stop: () => {
      stops += 1;
    },
    isSpeaking: () => false
  };

  return {
    output,
    calls,
    stops: () => stops,
    end() {
      finish?.();
    },
    fail() {
      reject?.(new Error("speech failed"));
    }
  };
}

/**
 * A bundled engine whose availability answer the test holds open. The first
 * press after load can then be observed before the build answers.
 */
function deferredBundled() {
  const calls: (readonly string[])[] = [];
  let release: ((answer: { available: boolean; reason: string | null }) => void) | null = null;

  const output: SpeechOutput = {
    availability: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    speak: (segments) =>
      new Promise<void>(() => {
        calls.push(segments);
      }),
    stop: () => {},
    isSpeaking: () => false
  };

  return {
    output,
    calls,
    answer(available: boolean, reason: string | null = null) {
      release?.({ available, reason });
    }
  };
}

async function bundledEngine(
  options: {
    readonly answer?: { available: boolean; reason: string | null };
    readonly lang?: string;
    readonly stored?: ReadAloudEngineChoice;
    readonly voices?: readonly ReadAloudVoiceLike[];
    readonly speech?: () => SpeechOutput | null;
  } = {}
) {
  const platform = fakeSynth(options.voices ?? [LOCAL_EN]);
  const bundled = fakeBundled(options.answer);
  const engine = createReadAloud(
    () => platform.synth,
    () => null,
    {
      speech: options.speech ?? (() => bundled.output),
      readEngine: () => options.stored ?? "automatic",
      language: () => options.lang ?? "en-US"
    }
  );
  engine.refresh();
  await settle();
  return { engine, platform, bundled };
}

/**
 * A voice port that records the options of every reply and holds the promise
 * open, so a test can observe the reply before it ends.
 */
function fakeVoicePort(answer = { available: true, reason: null as string | null }) {
  const calls: { segments: readonly string[]; options?: SpeechSpeakOptions }[] = [];
  let stops = 0;
  let finish: (() => void) | null = null;

  const output: SpeechOutput = {
    availability: async () => answer,
    speak: (segments, options) =>
      new Promise<void>((resolve) => {
        calls.push(options === undefined ? { segments } : { segments, options });
        finish = resolve;
      }),
    stop: () => {
      stops += 1;
    },
    isSpeaking: () => false
  };

  return {
    output,
    calls,
    stops: () => stops,
    end() {
      finish?.();
    }
  };
}

async function cloudEngine(
  options: {
    readonly stored?: ReadAloudEngineChoice;
    readonly lang?: string;
    readonly voices?: readonly ReadAloudVoiceLike[];
    readonly speech?: () => SpeechOutput | null;
  } = {}
) {
  const platform = fakeSynth(options.voices ?? [LOCAL_EN]);
  const port = fakeVoicePort();
  const engine = createReadAloud(
    () => platform.synth,
    () => null,
    {
      speech: options.speech ?? (() => port.output),
      readEngine: () => options.stored ?? "cloud",
      language: () => options.lang ?? "en-US"
    }
  );
  engine.refresh();
  await settle();
  return { engine, platform, port };
}

describe("the cloud voice", () => {
  test("a stored cloud choice is used as itself on any page and in any script", () => {
    for (const lang of ["en-US", "de-DE", "ja-JP", ""]) {
      for (const text of ["A reply.", "你好。", "Привет"]) {
        expect(
          chooseReadAloudEngine({ stored: "cloud", bundled: bundledState(true), lang, text })
        ).toEqual({ choice: "cloud", pinned: null, engine: "cloud" });
      }
    }
    expect(
      chooseReadAloudEngine({
        stored: "cloud",
        bundled: bundledState(false, "model-missing"),
        lang: "en",
        text: "A reply."
      })
    ).toEqual({ choice: "cloud", pinned: null, engine: "cloud" });
  });

  test("the cloud voice makes one request for the whole reply and names the proxy", async () => {
    const { engine, platform, port } = await cloudEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two." });

    expect(port.calls).toEqual([
      { segments: ["One.", "Two."], options: { engine: "cloud", proxyUrl: M1_PROXY_URL } }
    ]);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({
      state: "speaking",
      status: "started",
      engine: "cloud",
      availability: "available"
    });

    port.end();
    await settle();
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null });
  });

  test("the cloud voice is available without a local platform voice", async () => {
    const { engine, port } = await cloudEngine({ voices: [REMOTE] });

    expect(engine.snapshot()).toMatchObject({ engine: "cloud", availability: "available" });

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(port.calls).toHaveLength(1);
  });

  test("a stop on a cloud reply goes through the port that owns the request", async () => {
    const { engine, platform, port } = await cloudEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    // The press that started the reply cut whatever was playing; the stop that
    // follows must reach the port, not the platform synthesiser.
    const cancelled = platform.cancels();

    engine.stop();

    expect(port.stops()).toBeGreaterThanOrEqual(1);
    expect(platform.cancels()).toBe(cancelled);
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });
  });

  test("changing the engine mid-reply does not move the reply in flight", async () => {
    const { engine, platform, port } = await cloudEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    engine.setPreferredEngine("bundled");

    expect(port.calls).toHaveLength(1);
    expect(port.calls[0].options?.engine).toBe("cloud");
    expect(platform.spoken).toHaveLength(0);

    // The next reply is the one the new choice applies to.
    engine.stop();
    engine.speak({ messageId: "reply-2", text: "Three." });
    expect(port.calls).toHaveLength(2);
    expect(port.calls[1].options?.engine).toBe("bundled");
  });
});

describe("the bundled voice a reader chooses", () => {
  /** The eight presets a test bundle ships, in show order. */
  const TABLE = [
    { index: 3, name: "af_heart" },
    { index: 2, name: "af_bella" },
    { index: 7, name: "af_nova" },
    { index: 9, name: "af_sarah" },
    { index: 16, name: "am_michael" },
    { index: 14, name: "am_fenrir" },
    { index: 26, name: "bm_george" },
    { index: 21, name: "bf_emma" }
  ] as const;

  /** A bundled shell that reports a voice table and records what it is asked. */
  function voiceTable() {
    const calls: { segments: readonly string[]; speaker?: number }[] = [];
    const output: SpeechOutput = {
      availability: async () => ({
        available: true,
        reason: null,
        voices: TABLE,
        defaultSpeaker: 3
      }),
      speak: async (segments, options) => {
        calls.push(
          options?.speaker === undefined ? { segments } : { segments, speaker: options.speaker }
        );
      },
      stop: () => {},
      isSpeaking: () => false
    };
    return { output, calls };
  }

  async function withStoredVoice(stored: string | null) {
    const shell = voiceTable();
    const engine = createReadAloud(
      () => fakeSynth([]).synth,
      () => null,
      {
        speech: () => shell.output,
        readEngine: () => "bundled",
        readSpeaker: () => stored,
        language: () => "en-US"
      }
    );
    engine.refresh();
    await settle();
    return { engine, shell };
  }

  test("a stored voice that is not in the table reads as the default", async () => {
    const { engine, shell } = await withStoredVoice("zm_999");
    const snapshot = engine.snapshot();

    expect(snapshot.engine).toBe("bundled");
    expect(snapshot.bundledVoices).toEqual(TABLE);
    expect(snapshot.bundledDefaultSpeaker).toBe(3);
    expect(snapshot.bundledSpeaker).toBe(null);
    // The fallback is not silent: the control is told which name went missing.
    expect(snapshot.bundledStale).toBe("zm_999");

    // The reply still speaks: an unknown name costs the choice, not the voice.
    engine.speak({ messageId: "reply-1", text: "One. Two." });
    await settle();
    expect(shell.calls).toEqual([{ segments: ["One.", "Two."] }]);
  });

  test("a stored name that is in the table selects its index", async () => {
    const { engine, shell } = await withStoredVoice("af_bella");

    expect(engine.snapshot().bundledSpeaker).toBe(2);
    expect(engine.snapshot().bundledStale).toBe(null);

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    await settle();
    // One command for the reply, so every segment is spoken by one voice.
    expect(shell.calls).toEqual([{ segments: ["One.", "Two."], speaker: 2 }]);
  });

  test("choosing a voice changes the next reply and forgets a stale name", async () => {
    const { engine, shell } = await withStoredVoice("zm_999");
    expect(engine.snapshot().bundledStale).toBe("zm_999");

    engine.setPreferredBundledVoice("bf_emma");
    expect(engine.snapshot().bundledSpeaker).toBe(21);
    expect(engine.snapshot().bundledStale).toBe(null);

    engine.speak({ messageId: "reply-2", text: "Hello." });
    await settle();
    expect(shell.calls).toEqual([{ segments: ["Hello."], speaker: 21 }]);
  });

  test("choosing a voice changes the next reply and forgetting it restores the default", async () => {
    const { engine, shell } = await withStoredVoice(null);
    expect(engine.snapshot().bundledSpeaker).toBe(null);

    engine.setPreferredBundledVoice("bf_emma");
    expect(engine.snapshot().bundledSpeaker).toBe(21);

    engine.setPreferredBundledVoice("not-a-preset");
    expect(engine.snapshot().bundledSpeaker).toBe(null);

    engine.setPreferredBundledVoice("af_bella");
    engine.speak({ messageId: "reply-2", text: "Hello." });
    await settle();
    expect(shell.calls).toEqual([{ segments: ["Hello."], speaker: 2 }]);
  });
});

describe("the bundled engine's language boundary", () => {
  test("the bundled voice reads English only", () => {
    for (const lang of ["en", "en-US", "EN-gb"]) {
      expect(bundledSpeechSupports(lang)).toBe(true);
    }
    for (const lang of [
      "es-419",
      "fr",
      "hi-IN",
      "it-IT",
      "pt-BR",
      "ja-JP",
      "zh-Hans-CN",
      "de",
      "ko",
      "ar",
      ""
    ]) {
      expect(bundledSpeechSupports(lang)).toBe(false);
    }
  });

  test("automatic prefers the bundled engine only for an English page and a readable reply", () => {
    expect(
      chooseReadAloudEngine({
        stored: "automatic",
        bundled: bundledState(true),
        lang: "en-US",
        text: "A reply in English."
      })
    ).toEqual({ choice: "automatic", pinned: null, engine: "bundled" });
    for (const lang of ["es-ES", "fr", "ja-JP"]) {
      expect(
        chooseReadAloudEngine({
          stored: "automatic",
          bundled: bundledState(true),
          lang,
          text: "A reply."
        })
      ).toEqual({ choice: "automatic", pinned: null, engine: "platform" });
    }
    for (const text of ["你好。", "مرحبا", "Привет", "नमस्ते", "안녕하세요", "สวัสดี"]) {
      expect(
        chooseReadAloudEngine({
          stored: "automatic",
          bundled: bundledState(true),
          lang: "en",
          text
        })
      ).toEqual({ choice: "automatic", pinned: null, engine: "platform" });
    }
    expect(
      chooseReadAloudEngine({
        stored: "automatic",
        bundled: bundledState(false, "model-missing"),
        lang: "en",
        text: "A reply."
      })
    ).toEqual({ choice: "automatic", pinned: null, engine: "platform" });
    expect(
      chooseReadAloudEngine({
        stored: "automatic",
        bundled: bundledState(null),
        lang: "en",
        text: "A reply."
      })
    ).toEqual({ choice: "automatic", pinned: null, engine: "platform" });
  });

  test("a pin wins where the build can honour it, and both boundaries still apply", () => {
    expect(
      chooseReadAloudEngine({
        stored: "platform",
        bundled: bundledState(true),
        lang: "en",
        text: "A reply."
      }).engine
    ).toBe("platform");
    expect(
      chooseReadAloudEngine({
        stored: "bundled",
        bundled: bundledState(true),
        lang: "en",
        text: "A reply."
      }).engine
    ).toBe("bundled");
    expect(
      chooseReadAloudEngine({
        stored: "bundled",
        bundled: bundledState(true),
        lang: "de",
        text: "A reply."
      }).engine
    ).toBe("platform");
    expect(
      chooseReadAloudEngine({
        stored: "bundled",
        bundled: bundledState(true),
        lang: "en",
        text: "你好。"
      }).engine
    ).toBe("platform");
  });

  test("a pin the build cannot honour reads as automatic and keeps the pin's name", () => {
    expect(
      chooseReadAloudEngine({
        stored: "bundled",
        bundled: bundledState(false, "model-missing"),
        lang: "en",
        text: "A reply."
      })
    ).toEqual({ choice: "automatic", pinned: "bundled", engine: "platform" });
  });
});

describe("read-aloud through the bundled engine", () => {
  test("a supported reply is spoken by the bundled engine, not the platform voice", async () => {
    const { engine, platform, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two." });

    expect(bundled.calls).toEqual([["One.", "Two."]]);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({
      state: "speaking",
      status: "started",
      engine: "bundled",
      availability: "available"
    });

    bundled.end();
    await settle();

    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null });
  });

  test("the whole reply is one call, so no sentence can change voice", async () => {
    const { engine, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two! Three?" });

    expect(bundled.calls).toHaveLength(1);
    expect(bundled.calls[0]).toEqual(["One.", "Two!", "Three?"]);
  });

  test("an unsupported language keeps the platform's local voice", async () => {
    const { engine, platform, bundled } = await bundledEngine({
      lang: "de-DE",
      voices: [LOCAL_DE]
    });

    engine.speak({ messageId: "reply-1", text: "Ein Satz. Noch einer." });

    expect(bundled.calls).toHaveLength(0);
    expect(platform.last()?.voice).toEqual(LOCAL_DE);
    expect(engine.snapshot().engine).toBe("platform");
  });

  test("a reply in another script never reaches the bundled engine", async () => {
    const { engine, platform, bundled } = await bundledEngine();

    for (const text of ["你好。", "مرحبا", "Привет", "नमस्ते", "안녕하세요", "สวัสดี"]) {
      engine.speak({ messageId: "reply-1", text });
      expect(bundled.calls).toHaveLength(0);
      expect(platform.last()?.text).toBe(text);
      engine.stop();
    }
  });

  test("a non-English page never reaches the bundled engine, whatever the reply", async () => {
    for (const lang of ["es-ES", "fr", "ja-JP"]) {
      const { engine, platform, bundled } = await bundledEngine({
        lang,
        voices: [LOCAL_EN]
      });

      engine.speak({ messageId: "reply-1", text: "A reply." });

      expect(bundled.calls).toHaveLength(0);
      expect(platform.last()?.text).toBe("A reply.");
    }
  });

  test("the bundled engine makes read-aloud available without a platform voice", async () => {
    const { engine, bundled } = await bundledEngine({ voices: [REMOTE] });

    expect(engine.snapshot().availability).toBe("available");

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(bundled.calls).toHaveLength(1);
  });

  test("a build without the bundled engine keeps the platform path", async () => {
    const { engine, platform, bundled } = await bundledEngine({ speech: () => null });

    expect(engine.snapshot().bundled).toEqual({
      supported: false,
      available: false,
      reason: null
    });

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.text).toBe("One.");
    expect(bundled.calls).toHaveLength(0);
  });

  test("a bundled engine that cannot speak falls back and reports why", async () => {
    const { engine, platform, bundled } = await bundledEngine({
      answer: { available: false, reason: "model-missing" }
    });

    expect(engine.snapshot().bundled).toEqual({
      supported: true,
      available: false,
      reason: "model-missing"
    });
    expect(engine.snapshot().engine).toBe("platform");

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.text).toBe("One.");
    expect(bundled.calls).toHaveLength(0);
  });

  test("a pinned bundled choice the build cannot provide reads as automatic", async () => {
    const { engine, platform, bundled } = await bundledEngine({
      stored: "bundled",
      answer: { available: false, reason: "runtime-missing" }
    });

    expect(() => engine.snapshot()).not.toThrow();
    expect(engine.snapshot()).toMatchObject({
      engineChoice: "automatic",
      enginePinned: "bundled",
      engine: "platform"
    });

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.text).toBe("One.");
    expect(bundled.calls).toHaveLength(0);
  });

  test("a pinned bundled choice on a build with no bundled engine reads as automatic", async () => {
    const { engine, platform } = await bundledEngine({
      stored: "bundled",
      speech: () => null
    });

    expect(engine.snapshot()).toMatchObject({
      engineChoice: "automatic",
      enginePinned: "bundled",
      engine: "platform"
    });

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.last()?.text).toBe("One.");
  });

  test("a pinned platform choice never uses the bundled engine", async () => {
    const { engine, platform, bundled } = await bundledEngine({ stored: "platform" });

    engine.speak({ messageId: "reply-1", text: "One." });

    expect(engine.snapshot().engine).toBe("platform");
    expect(bundled.calls).toHaveLength(0);
    expect(platform.last()?.text).toBe("One.");
  });

  test("a remote voice is never reached on the fallback path", async () => {
    const { engine, platform, bundled } = await bundledEngine({
      voices: [REMOTE],
      answer: { available: false, reason: "model-missing" }
    });

    engine.speak({ messageId: "reply-1", text: "One." });

    expect(platform.spoken).toHaveLength(0);
    expect(bundled.calls).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({
      state: "idle",
      status: "failed",
      availability: "no-local-voice"
    });
    expect(readAloudAnnouncement(engine.snapshot())).toContain("without sending the text away");
  });

  test("a press before the build answers waits for the bundled engine", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US"
      }
    );

    engine.speak({ messageId: "reply-1", text: "One. Two." });

    // The press is held, not read in the wrong voice: nothing has spoken and
    // no engine has been chosen yet.
    expect(bundled.calls).toHaveLength(0);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot().state).toBe("idle");

    bundled.answer(true);
    await settle();

    expect(bundled.calls).toEqual([["One.", "Two."]]);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({ state: "speaking", engine: "bundled" });
  });

  test("a held press falls back to the platform voice when the answer says no", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US"
      }
    );

    engine.speak({ messageId: "reply-1", text: "One." });
    bundled.answer(false, "model-missing");
    await settle();

    expect(bundled.calls).toHaveLength(0);
    expect(platform.last()?.text).toBe("One.");
    expect(engine.snapshot()).toMatchObject({ state: "speaking", engine: "platform" });
  });

  test("a pinned bundled engine is held for the same answer", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        readEngine: () => "bundled",
        language: () => "en-US"
      }
    );

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.spoken).toHaveLength(0);

    bundled.answer(true);
    await settle();

    expect(bundled.calls).toEqual([["One."]]);
    expect(platform.spoken).toHaveLength(0);
  });

  test("a stop cancels a press that is still waiting for the build", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US"
      }
    );

    engine.speak({ messageId: "reply-1", text: "One." });
    engine.stop();
    bundled.answer(true);
    await settle();

    expect(bundled.calls).toHaveLength(0);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "idle" });
  });

  test("a newer press supersedes one that is still waiting", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US"
      }
    );

    engine.speak({ messageId: "reply-1", text: "First." });
    engine.speak({ messageId: "reply-2", text: "Second." });
    bundled.answer(true);
    await settle();

    expect(bundled.calls).toEqual([["Second."]]);
  });

  test("a code-only reply speaks nothing on either engine", async () => {
    const { engine, platform, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "```\nonly code\n```" });

    expect(engine.snapshot().status).toBe("empty");
    expect(bundled.calls).toHaveLength(0);
    expect(platform.spoken).toHaveLength(0);
  });

  test("a code-only turn reports empty without asking for a platform voice", () => {
    // Nothing is going to be spoken, so the press must not wait for a voice
    // list it cannot use; `empty` is the accurate answer and the refusal for a
    // remote-only device stays on the path that would actually speak.
    const platform = fakeSynth([REMOTE]);
    const engine = createReadAloud(() => platform.synth);

    engine.speak({ messageId: "reply-1", text: "```\nonly code\n```" });

    expect(engine.snapshot().status).toBe("empty");
    expect(platform.attachments()).toBe(0);
    expect(platform.spoken).toHaveLength(0);
  });

  test("a language outside the bundled set speaks without waiting for the probe", async () => {
    const platform = fakeSynth([LOCAL_DE]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "de-DE",
        holdTimeoutMs: 1_000
      }
    );

    engine.speak({ messageId: "reply-1", text: "Ein Satz." });

    // The answer cannot change the engine for this reply, so it is not waited
    // on; the platform voice speaks at once.
    expect(platform.last()?.text).toBe("Ein Satz.");
    expect(bundled.calls).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({ state: "speaking", engine: "platform" });

    // The probe still runs, so the next reply has the answer.
    bundled.answer(true);
    await settle();
    expect(engine.snapshot().bundled.available).toBe(true);
  });

  test("a probe that never settles falls back to the platform voice", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US",
        holdTimeoutMs: 5
      }
    );

    engine.speak({ messageId: "reply-1", text: "One." });
    expect(platform.spoken).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 20));

    // The press is not stranded: the platform voice reads it, and the control
    // reports the bundled engine's state.
    expect(bundled.calls).toHaveLength(0);
    expect(platform.last()?.text).toBe("One.");
    expect(engine.snapshot()).toMatchObject({
      state: "speaking",
      engine: "platform",
      bundled: { supported: true, available: false, reason: "timeout" }
    });
  });

  test("a late answer after the wait is used by the next reply", async () => {
    const platform = fakeSynth([LOCAL_EN]);
    const bundled = deferredBundled();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        language: () => "en-US",
        holdTimeoutMs: 5
      }
    );

    engine.speak({ messageId: "reply-1", text: "One." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(platform.spoken).toHaveLength(1);

    bundled.answer(true);
    await settle();
    expect(engine.snapshot().bundled.available).toBe(true);

    engine.stop();
    engine.speak({ messageId: "reply-2", text: "Two." });
    expect(bundled.calls).toEqual([["Two."]]);
  });

  test("stopping a bundled reply stops the shell queue", async () => {
    const { engine, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "One. Two." });
    engine.stop();

    expect(bundled.stops()).toBeGreaterThan(0);
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });

    // The stopped reply's late resolution must not restart anything.
    bundled.end();
    await settle();
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });
  });

  test("a second reply replaces a bundled one", async () => {
    const { engine, platform, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "First." });
    engine.speak({ messageId: "reply-2", text: "Second." });

    expect(bundled.stops()).toBeGreaterThan(0);
    expect(bundled.calls).toEqual([["First."], ["Second."]]);
    expect(platform.spoken).toHaveLength(0);
    expect(engine.snapshot()).toMatchObject({ state: "speaking", messageId: "reply-2" });
  });

  test("a bundled failure is reported, not swallowed", async () => {
    const { engine, bundled } = await bundledEngine();

    engine.speak({ messageId: "reply-1", text: "One." });
    bundled.fail();
    await settle();

    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "failed" });
    expect(readAloudAnnouncement(engine.snapshot())).toBe(
      "Cottage could not read this message aloud."
    );
  });

  test("an engine pin changes the next reply, not the one being spoken", async () => {
    const { engine, bundled } = await bundledEngine({ stored: "platform" });

    engine.speak({ messageId: "reply-1", text: "One." });
    engine.setPreferredEngine("bundled");

    expect(engine.snapshot().state).toBe("speaking");
    expect(bundled.calls).toHaveLength(0);

    engine.stop();
    engine.speak({ messageId: "reply-2", text: "Two." });
    expect(bundled.calls).toEqual([["Two."]]);
  });
});

describe("the desktop bundled engine's resolver", () => {
  test("is absent off the desktop shell, so the browser keeps its read-aloud", () => {
    const output = fakeBundled();
    let built = 0;
    const resolve = createDesktopSpeech(
      () => false,
      () => {
        built += 1;
        return output.output;
      }
    );

    expect(resolve()).toBeNull();
    expect(resolve()).toBeNull();
    expect(built).toBe(0);
  });

  test("is absent on a phone, whose read-aloud is the platform engine", () => {
    let built = 0;
    const resolve = createDesktopSpeech(
      () => false,
      () => {
        built += 1;
        return fakeBundled().output;
      }
    );

    expect(resolve()).toBeNull();
    expect(built).toBe(0);
  });

  test("resolves one adapter on desktop, the same object on every call", () => {
    const output = fakeBundled();
    const resolve = createDesktopSpeech(
      () => true,
      () => output.output
    );

    expect(resolve()).toBe(output.output);
    expect(resolve()).toBe(output.output);
  });

  test("a platform that has not settled is asked again, not cached as no engine", () => {
    const output = fakeBundled();
    let calls = 0;
    const resolve = createDesktopSpeech(
      () => {
        calls += 1;
        return calls === 1 ? null : true;
      },
      () => output.output
    );

    expect(resolve()).toBeNull();
    expect(resolve()).toBe(output.output);
  });

  test("gives up after one retry, so a snapshot stops asking", () => {
    let calls = 0;
    const resolve = createDesktopSpeech(
      () => {
        calls += 1;
        return null;
      },
      () => fakeBundled().output
    );

    expect(resolve()).toBeNull();
    expect(resolve()).toBeNull();
    // The hot path has stopped asking: a third snapshot neither calls the
    // detector nor builds an adapter.
    expect(resolve()).toBeNull();
    expect(calls).toBe(2);
  });
});
