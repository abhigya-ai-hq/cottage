import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { SpeechOutput } from "@/ports/speech";
import {
  M1_PREFERENCES_SCHEMA,
  M1_PREFERENCES_STORAGE_KEY,
  type M1PreferenceStorage
} from "@/m1/preferences";
import {
  createReadAloud,
  type ReadAloudEngine,
  type ReadAloudSynth,
  type ReadAloudVoiceLike
} from "@/m1/voice";
import { ReadAloudVoiceControl } from "./ReadAloudVoiceControl";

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

/** A bundled shell that reports the preset table. */
function shell(answer = true): SpeechOutput {
  return {
    availability: async () => ({
      available: answer,
      reason: answer ? null : "model-missing",
      voices: TABLE,
      defaultSpeaker: 3
    }),
    speak: async () => {},
    stop: () => {},
    isSpeaking: () => false
  };
}

/** A store that records what the control writes, optionally starting full. */
function memoryStorage(
  stored: Record<string, unknown> = {}
): M1PreferenceStorage & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  if (Object.keys(stored).length > 0) {
    values.set(
      M1_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "standard",
        readAloudVoice: null,
        showToolDetail: false,
        ...stored
      })
    );
  }
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

/** A store that refuses every write. */
const BLOCKED: M1PreferenceStorage = {
  getItem: () => null,
  setItem: () => {
    throw new Error("quota");
  }
};

type EngineOptions = {
  readonly stored?: string | null;
  readonly answer?: boolean;
  readonly engine?: "automatic" | "bundled" | "platform" | "cloud";
  /** The page's language, which the engine reads before the stored choice. */
  readonly language?: string;
};

/** The real engine over a stub shell, so the control is bound to what ships. */
function bundledEngine(options: EngineOptions = {}): ReadAloudEngine {
  const engine = createReadAloud(
    () => null,
    () => null,
    {
      speech: () => shell(options.answer ?? true),
      readEngine: () => options.engine ?? "bundled",
      readSpeaker: () => options.stored ?? null,
      language: () => options.language ?? "en-US"
    }
  );
  engine.refresh();
  return engine;
}

/** The app's own voice, as a phone advertises it: the sealed service reading. */
const APP_VOICE: ReadAloudVoiceLike = {
  name: "Cottage voice",
  lang: "en",
  localService: false,
  appVoice: true
};

/** A synth standing in for a phone, which advertises the app's own voice. */
function phoneSynth(voices: readonly ReadAloudVoiceLike[] = [APP_VOICE]): ReadAloudSynth {
  return {
    createUtterance: (text) => ({
      text,
      lang: "en",
      voice: null,
      rate: 1,
      onend: null,
      onerror: null
    }),
    speak: () => {},
    cancel: () => {},
    getVoices: () => voices
  };
}

/**
 * A phone-shaped engine: no bundle port at all, and a synth whose own voice is
 * the sealed service. This is what `nativeTtsSynth` publishes on Android, where
 * the shell entry reports no presets because the APK ships no voice model.
 */
function phoneEngine(voices?: readonly ReadAloudVoiceLike[]): ReadAloudEngine {
  const engine = createReadAloud(
    () => phoneSynth(voices),
    () => null,
    {
      speech: () => null,
      readEngine: () => "automatic",
      language: () => "en-US"
    }
  );
  engine.refresh();
  return engine;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function renderControl(
  engine: ReadAloudEngine,
  storage?: M1PreferenceStorage | null
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<ReadAloudVoiceControl engine={engine} storage={storage} />);
  });
  await act(async () => {
    await settle();
  });
  return root;
}

function selectOf(root: ReactTestRenderer) {
  return root.root.findAll((node) => node.type === "select")[0];
}

function optionsOf(root: ReactTestRenderer): string[] {
  return selectOf(root)
    .findAll((node) => node.type === "option")
    .map((node) => String(node.props.children));
}

describe("the bundled voice picker", () => {
  test("lists the eight voices by their human labels and marks the default", async () => {
    const root = await renderControl(bundledEngine(), memoryStorage());

    expect(optionsOf(root)).toEqual([
      "Heart (default)",
      "Bella",
      "Nova",
      "Sarah",
      "Michael",
      "Fenrir",
      "George",
      "Emma",
      "Device voice",
      "Cloud voice"
    ]);
    expect(selectOf(root).props.value).toBe("3");
  });

  test("shows the stored voice when this build still ships it", async () => {
    const root = await renderControl(bundledEngine({ stored: "bf_emma" }), memoryStorage());

    expect(selectOf(root).props.value).toBe("21");
  });

  test("a stored voice this build dropped reads as the default and says so", async () => {
    const root = await renderControl(bundledEngine({ stored: "zm_999" }), memoryStorage());

    expect(selectOf(root).props.value).toBe("3");
    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toBe("zm_999 isn't in this version, so replies use the default voice.");
  });

  test("a dropped voice with a known label is named the way the menu names it", async () => {
    const root = await renderControl(bundledEngine({ stored: "af_sky" }), memoryStorage());

    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toBe("Sky isn't in this version, so replies use the default voice.");
  });

  test("a voice pinned on a build that cannot speak says why it fell back", async () => {
    const root = await renderControl(
      bundledEngine({ stored: "af_heart", answer: false }),
      memoryStorage({ readAloudBundledVoice: "af_heart" })
    );

    expect(selectOf(root).props.value).toBe("device");
    expect(optionsOf(root)).toEqual(["Device voice", "Cloud voice"]);
    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toBe(
      "Not in use: the voice model is not in this version, so replies use the platform voice."
    );
  });

  test("choosing a voice stores its stable name and reports the save", async () => {
    const storage = memoryStorage();
    const engine = bundledEngine();
    const root = await renderControl(engine, storage);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "21" } });
    });

    expect(engine.snapshot().bundledSpeaker).toBe(21);
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudBundledVoice: "bf_emma"
    });
    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toBe("Saved.");
  });

  test("choosing the default stores no voice at all", async () => {
    const storage = memoryStorage();
    const root = await renderControl(bundledEngine({ stored: "bf_emma" }), storage);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "3" } });
    });

    const stored = JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "");
    expect(stored.readAloudBundledVoice).toBeUndefined();
  });

  test("a refused write is reported instead of claimed as a save", async () => {
    const root = await renderControl(bundledEngine(), BLOCKED);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "2" } });
    });

    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toContain("Couldn't save on this device");
  });

  test("an install that never chose an engine speaks with the bundled voice", async () => {
    const root = await renderControl(bundledEngine({ engine: "automatic" }), memoryStorage());

    expect(selectOf(root).props.value).toBe("3");
  });

  test("the cloud voice is offered and reads back as the current choice", async () => {
    const root = await renderControl(
      bundledEngine({ engine: "cloud" }),
      memoryStorage({ readAloudEngine: "cloud" })
    );

    expect(selectOf(root).props.value).toBe("cloud");
    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toContain("cloud voice");
  });

  test("choosing the cloud voice stores the engine and keeps the bundled name", async () => {
    const storage = memoryStorage({ readAloudEngine: "bundled", readAloudBundledVoice: "bf_emma" });
    const engine = bundledEngine({ stored: "bf_emma" });
    const root = await renderControl(engine, storage);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "cloud" } });
    });

    expect(engine.snapshot().engine).toBe("cloud");
    expect(selectOf(root).props.value).toBe("cloud");
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "cloud",
      readAloudBundledVoice: "bf_emma"
    });
  });

  test("choosing a bundled voice from the cloud voice goes back on device", async () => {
    const storage = memoryStorage({ readAloudEngine: "cloud" });
    const engine = bundledEngine({ engine: "cloud" });
    const root = await renderControl(engine, storage);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "21" } });
    });

    expect(engine.snapshot().engine).toBe("bundled");
    expect(engine.snapshot().bundledSpeaker).toBe(21);
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "bundled",
      readAloudBundledVoice: "bf_emma"
    });
  });

  test("the cloud voice stays offered on a build whose bundle cannot speak", async () => {
    const root = await renderControl(
      bundledEngine({ engine: "cloud", answer: false }),
      memoryStorage({ readAloudEngine: "cloud" })
    );

    expect(selectOf(root).props.value).toBe("cloud");
  });

  test("a refused bundle names the cloud voice, not the preset, when cloud is chosen", async () => {
    const root = await renderControl(
      bundledEngine({ engine: "cloud", answer: false, stored: "af_heart" }),
      memoryStorage({ readAloudEngine: "cloud", readAloudBundledVoice: "af_heart" })
    );

    const status = root.root.findAll(
      (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
    )[0].props.children;

    expect(status).toContain("cloud voice");
    expect(status).not.toContain("Not in use");
  });

  test("a build whose bundle cannot speak still offers the cloud voice", async () => {
    const root = await renderControl(bundledEngine({ answer: false }), memoryStorage());

    expect(selectOf(root).props.value).toBe("device");
    expect(optionsOf(root)).toEqual(["Device voice", "Cloud voice"]);
  });

  test("the row is absent on a build with no bundled engine", async () => {
    const engine = createReadAloud(
      () => null,
      () => null,
      {
        speech: () => null,
        language: () => "en-US"
      }
    );

    const root = await renderControl(engine, memoryStorage());

    expect(selectOf(root)).toBeUndefined();
    expect(
      root.root.findAll((node) => node.props["data-testid"] === "m1-settings-bundled-voice-status")
    ).toEqual([]);
  });
});

describe("the voice row on a phone", () => {
  function rowNodes(root: Awaited<ReturnType<typeof renderControl>>) {
    return root.root.findAll(
      (node) =>
        node.props["data-testid"] === "m1-settings-bundled-voice-status" ||
        node.props.label === "Voice"
    );
  }

  test("a phone with the sealed service shows no row and no choice", async () => {
    const root = await renderControl(phoneEngine(), memoryStorage());

    expect(selectOf(root)).toBeUndefined();
    expect(rowNodes(root)).toEqual([]);
  });

  test("a stored preset on a phone is hidden and left stored", async () => {
    const storage = memoryStorage({ readAloudBundledVoice: "bf_emma" });
    const root = await renderControl(phoneEngine(), storage);

    expect(selectOf(root)).toBeUndefined();
    expect(rowNodes(root)).toEqual([]);
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudBundledVoice: "bf_emma"
    });
  });

  test("the row is absent on a phone that reports no voice at all", async () => {
    const root = await renderControl(phoneEngine([]), memoryStorage());

    expect(selectOf(root)).toBeUndefined();
    expect(rowNodes(root)).toEqual([]);
  });

  test("a phone with no service reach still shows no non-configurable row", async () => {
    // The service is unreachable, so the phone publishes Android's own
    // `TextToSpeech` instead of the app voice. There is no picker, so the row
    // stays hidden rather than showing a static device-voice statement.
    const root = await renderControl(
      phoneEngine([{ name: "Phone voice", lang: "en", localService: true }]),
      memoryStorage()
    );

    expect(selectOf(root)).toBeUndefined();
    expect(rowNodes(root)).toEqual([]);
  });

  test("a stored preset on a device-voice shell is hidden and left stored", async () => {
    const storage = memoryStorage({ readAloudBundledVoice: "bf_emma" });
    const root = await renderControl(
      phoneEngine([{ name: "Phone voice", lang: "en", localService: true }]),
      storage
    );

    expect(selectOf(root)).toBeUndefined();
    expect(rowNodes(root)).toEqual([]);
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudBundledVoice: "bf_emma"
    });
  });
});

describe("the select follows the engine that will speak", () => {
  test("a non-English page names the device voice despite a stored preset", async () => {
    // The stored preset is still there, but the page is French: the bundle
    // cannot read it, so the platform voice speaks and the row must say so.
    const storage = memoryStorage({ readAloudBundledVoice: "bf_emma" });
    const engine = bundledEngine({ stored: "bf_emma", language: "fr-FR" });
    const root = await renderControl(engine, storage);

    expect(engine.snapshot().engine).toBe("platform");
    expect(selectOf(root).props.value).toBe("device");
    expect(optionsOf(root)).toContain("Device voice");

    // And the page that can be read brings the preset back, so nothing is lost.
    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "21" } });
    });
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "bundled",
      readAloudBundledVoice: "bf_emma"
    });
  });

  test("a stored platform choice is shown as device voice, and a preset is one pick away", async () => {
    const storage = memoryStorage({ readAloudEngine: "platform" });
    const engine = bundledEngine({ engine: "platform" });
    const root = await renderControl(engine, storage);

    expect(engine.snapshot().engine).toBe("platform");
    expect(selectOf(root).props.value).toBe("device");

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "21" } });
    });

    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "bundled",
      readAloudBundledVoice: "bf_emma"
    });
    expect(selectOf(root).props.value).toBe("21");
  });
});

describe("leaving the cloud voice", () => {
  test("a refusing bundle lets the reader go cloud → platform", async () => {
    const storage = memoryStorage({ readAloudEngine: "cloud" });
    const engine = bundledEngine({ answer: false, engine: "cloud" });
    const root = await renderControl(engine, storage);

    expect(selectOf(root).props.value).toBe("cloud");
    expect(optionsOf(root)).toEqual(["Device voice", "Cloud voice"]);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "device" } });
    });

    expect(engine.snapshot().engine).toBe("platform");
    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "platform"
    });
    expect(selectOf(root).props.value).toBe("device");
  });

  test("a stored preset on a refusing bundle survives the walk back to platform", async () => {
    const storage = memoryStorage({ readAloudEngine: "cloud", readAloudBundledVoice: "bf_emma" });
    const engine = bundledEngine({ answer: false, stored: "bf_emma", engine: "cloud" });
    const root = await renderControl(engine, storage);

    await act(async () => {
      selectOf(root).props.onChange({ target: { value: "device" } });
    });

    expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toMatchObject({
      readAloudEngine: "platform",
      readAloudBundledVoice: "bf_emma"
    });
    expect(
      root.root.findAll(
        (node) => node.props["data-testid"] === "m1-settings-bundled-voice-status"
      )[0].props.children
    ).toContain("Not in use");
  });
});

describe("voice locked by plan or loading state", () => {
  test("the cloud option is disabled, choosing it is blocked, and the Pro hint shows", async () => {
    const engine = bundledEngine();
    const storage = memoryStorage();
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(<ReadAloudVoiceControl engine={engine} storage={storage} voiceLocked />);
    });
    await act(async () => {
      await settle();
    });
    const select = selectOf(root);
    expect(select.props["data-voice-locked"]).toBe("true");
    const cloud = select
      .findAll((node) => node.type === "option")
      .find((node) => String(node.props.children) === "Cloud voice");
    expect(cloud?.props.disabled).toBe(true);
    expect(
      root.root.findByProps({ "data-testid": "m1-settings-bundled-voice-status" }).props.children
    ).toBe("Voice comes with Pro");

    await act(async () => {
      select.props.onChange({ target: { value: "cloud" } });
    });
    expect(engine.snapshot().engine).not.toBe("cloud");
    expect(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "").not.toContain("cloud");
  });

  test("a stored cloud choice cannot read as active while locked", async () => {
    const engine = bundledEngine({ engine: "cloud" });
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <ReadAloudVoiceControl
          engine={engine}
          storage={memoryStorage({ readAloudEngine: "cloud" })}
          voiceLocked
        />
      );
    });
    await act(async () => {
      await settle();
    });
    expect(selectOf(root).props.value).not.toBe("cloud");
  });

  test("a locked phone still shows no non-configurable voice row", async () => {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <ReadAloudVoiceControl
          engine={phoneEngine([{ name: "Phone voice", lang: "en", localService: true }])}
          storage={memoryStorage()}
          voiceLocked
        />
      );
    });
    await act(async () => {
      await settle();
    });
    expect(selectOf(root)).toBeUndefined();
    expect(root.root.findAll((node) => node.props.label === "Voice")).toEqual([]);
  });
});
