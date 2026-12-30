import { expect, test } from "bun:test";
import {
  DEFAULT_M1_PREFERENCES,
  M1_PREFERENCES_SCHEMA,
  M1_PREFERENCES_STORAGE_KEY,
  M1_TEXT_SIZES,
  applyStoredPreferences,
  applyTextSize,
  readPreferences,
  textSizeScale,
  writePreferences,
  type M1PreferenceRoot,
  type M1PreferenceStorage
} from "./preferences";

interface MemoryStorage extends M1PreferenceStorage {
  readonly values: Map<string, string>;
}

function memoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

interface MemoryRoot extends M1PreferenceRoot {
  readonly style: { fontSize: string };
}

function memoryRoot(): MemoryRoot {
  return {
    style: { fontSize: "" }
  };
}

function stored(value: unknown): string {
  return JSON.stringify(value);
}

test("ships the standard size in one versioned, namespaced key", () => {
  expect(DEFAULT_M1_PREFERENCES).toEqual({
    schema: 1,
    textSize: "standard",
    readAloudVoice: null,
    readAloudEngine: "automatic",
    showToolDetail: false
  });
  expect(M1_TEXT_SIZES).toEqual(["standard", "large", "larger"]);
  expect(M1_PREFERENCES_STORAGE_KEY.startsWith("cottage.m1.")).toBe(true);
  expect(M1_PREFERENCES_STORAGE_KEY.endsWith(".v1")).toBe(true);

  const storage = memoryStorage();
  expect(readPreferences(storage)).toEqual(DEFAULT_M1_PREFERENCES);
  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: null,
        readAloudEngine: "automatic",
        showToolDetail: false
      },
      storage
    )
  ).toBe(true);
  // One key, one record: nothing here can reach Evolu or a relay.
  expect([...storage.values.keys()]).toEqual([M1_PREFERENCES_STORAGE_KEY]);
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    showToolDetail: false
  });
});

test("a record written before the verbosity switch reads it as off", () => {
  // The schema did not move: the key is additive, so a record from an older
  // build keeps every choice it made and gains one default.
  const storage = memoryStorage({
    [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
      schema: 1,
      textSize: "larger",
      readAloudVoice: "Samantha"
    })
  });

  expect(readPreferences(storage)).toEqual({
    schema: 1,
    textSize: "larger",
    readAloudVoice: "Samantha",
    readAloudEngine: "automatic",
    showToolDetail: false
  });

  // Anything that is not `true` is off: a hand-edited or corrupt value must not
  // turn a preference on that the reader never chose.
  for (const value of [1, "true", {}, null, "yes"]) {
    expect(
      readPreferences(
        memoryStorage({
          [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
            schema: 1,
            textSize: "standard",
            showToolDetail: value
          })
        })
      )
    ).toEqual({
      schema: 1,
      textSize: "standard",
      readAloudVoice: null,
      readAloudEngine: "automatic",
      showToolDetail: false
    });
  }
});

test("round-trips every step", () => {
  for (const textSize of M1_TEXT_SIZES) {
    const storage = memoryStorage();
    expect(
      writePreferences(
        {
          schema: M1_PREFERENCES_SCHEMA,
          textSize,
          readAloudVoice: null,
          readAloudEngine: "automatic",
          showToolDetail: false
        },
        storage
      )
    ).toBe(true);
    expect(readPreferences(storage)).toEqual({
      schema: 1,
      textSize,
      readAloudVoice: null,
      readAloudEngine: "automatic",
      showToolDetail: false
    });
  }
});

test("round-trips the read-aloud voice by name", () => {
  const storage = memoryStorage();
  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: "Samantha (Enhanced)",
        readAloudEngine: "automatic",
        showToolDetail: true
      },
      storage
    )
  ).toBe(true);
  expect(readPreferences(storage)).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: "Samantha (Enhanced)",
    readAloudEngine: "automatic",
    showToolDetail: true
  });
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: "Samantha (Enhanced)",
    showToolDetail: true
  });
});

test("the read-aloud engine defaults to automatic and is stored only when pinned", () => {
  expect(DEFAULT_M1_PREFERENCES.readAloudEngine).toBe("automatic");

  // The default is implicit: a build without the choice never writes the field,
  // so a record that never leaves it keeps a shape the older build understands.
  const automatic = memoryStorage();
  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: null,
        readAloudEngine: "automatic",
        showToolDetail: false
      },
      automatic
    )
  ).toBe(true);
  expect(JSON.parse(automatic.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    showToolDetail: false
  });

  const pinned = memoryStorage();
  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: null,
        readAloudEngine: "bundled",
        showToolDetail: false
      },
      pinned
    )
  ).toBe(true);
  expect(readPreferences(pinned)).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    readAloudEngine: "bundled",
    showToolDetail: false
  });
  expect(JSON.parse(pinned.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    readAloudEngine: "bundled",
    showToolDetail: false
  });
});

test("an unreadable engine choice reads as automatic without costing the rest", () => {
  const withEngine = (readAloudEngine: unknown) =>
    memoryStorage({
      [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        schema: 1,
        textSize: "larger",
        readAloudVoice: "Daniel",
        readAloudEngine
      })
    });

  for (const value of ["neural", "", 42, null, { engine: "bundled" }]) {
    expect(readPreferences(withEngine(value))).toEqual({
      schema: 1,
      textSize: "larger",
      readAloudVoice: "Daniel",
      readAloudEngine: "automatic",
      showToolDetail: false
    });
  }

  // A record from before the choice existed reads as automatic.
  expect(
    readPreferences(
      memoryStorage({
        [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
          schema: 1,
          textSize: "large",
          readAloudVoice: null
        })
      })
    )
  ).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    readAloudEngine: "automatic",
    showToolDetail: false
  });
});

test("a bundled voice choice is stored beside the engine and reads back", () => {
  const storage = memoryStorage();

  expect(
    writePreferences({ ...DEFAULT_M1_PREFERENCES, readAloudBundledVoice: " zf_007 " }, storage)
  ).toBe(true);
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "standard",
    readAloudVoice: null,
    readAloudBundledVoice: "zf_007",
    showToolDetail: false
  });
  expect(readPreferences(storage).readAloudBundledVoice).toBe("zf_007");
});

test("an unreadable bundled voice reads as the default and costs nothing else", () => {
  const withVoice = (readAloudBundledVoice: unknown) =>
    memoryStorage({
      [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        schema: 1,
        textSize: "larger",
        readAloudBundledVoice
      })
    });

  for (const value of [42, null, "", "   ", "x".repeat(121), { name: "zm_009" }, ["zm_009"]]) {
    const preferences = readPreferences(withVoice(value));
    expect(preferences.readAloudBundledVoice ?? null).toBe(null);
    expect(preferences.textSize).toBe("larger");
  }

  // A record from before the choice existed reads as the default voice, and a
  // missing store is not a throw either.
  expect(readPreferences(memoryStorage()).readAloudBundledVoice ?? null).toBe(null);
});

test("a bad voice name costs the voice choice, not the text size", () => {
  const withVoice = (readAloudVoice: unknown) =>
    memoryStorage({
      [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        schema: 1,
        textSize: "larger",
        readAloudVoice
      })
    });

  for (const value of [42, null, "", "   ", "x".repeat(121), { name: "Samantha" }]) {
    expect(readPreferences(withVoice(value))).toEqual({
      schema: 1,
      textSize: "larger",
      readAloudVoice: null,
      readAloudEngine: "automatic",
      showToolDetail: false
    });
  }

  // A record from before the voice choice existed still keeps its text size.
  expect(
    readPreferences(
      memoryStorage({
        [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({ schema: 1, textSize: "large" })
      })
    )
  ).toEqual({
    schema: 1,
    textSize: "large",
    readAloudVoice: null,
    readAloudEngine: "automatic",
    showToolDetail: false
  });
});

test("reads the defaults for a missing, blocked, or malformed store", () => {
  expect(readPreferences(null)).toEqual(DEFAULT_M1_PREFERENCES);

  const blocked: M1PreferenceStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {}
  };
  expect(readPreferences(blocked)).toEqual(DEFAULT_M1_PREFERENCES);

  const malformed = [
    "{",
    "",
    "null",
    "42",
    "[]",
    '"large"',
    stored({ textSize: "large" }),
    stored({ schema: 2, textSize: "large" }),
    stored({ schema: "1", textSize: "large" }),
    stored({ schema: 1 }),
    stored({ schema: 1, textSize: "huge" }),
    stored({ schema: 1, textSize: null })
  ];

  for (const raw of malformed) {
    expect(readPreferences(memoryStorage({ [M1_PREFERENCES_STORAGE_KEY]: raw }))).toEqual(
      DEFAULT_M1_PREFERENCES
    );
  }
});

test("a write can only produce the shipped shape", () => {
  const storage = memoryStorage();

  // A caller cannot smuggle an unknown step or an extra field into the record.
  const accepted = writePreferences(
    {
      schema: M1_PREFERENCES_SCHEMA,
      textSize: "huge" as never,
      readAloudVoice: "   ",
      readAloudEngine: "automatic",
      showToolDetail: "yes" as never
    },
    storage
  );

  expect(accepted).toBe(true);
  const raw = storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "";
  expect(JSON.parse(raw)).toEqual({
    schema: 1,
    textSize: "standard",
    readAloudVoice: null,
    showToolDetail: false
  });
});

test("a blocked write reports failure instead of claiming a save", () => {
  const blocked: M1PreferenceStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    }
  };

  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: null,
        readAloudEngine: "automatic",
        showToolDetail: false
      },
      blocked
    )
  ).toBe(false);
  expect(
    writePreferences(
      {
        schema: M1_PREFERENCES_SCHEMA,
        textSize: "large",
        readAloudVoice: null,
        readAloudEngine: "automatic",
        showToolDetail: false
      },
      null
    )
  ).toBe(false);
});

test("each step is a larger root percentage, not a pixel override", () => {
  const scales = M1_TEXT_SIZES.map((size) => textSizeScale(size));

  expect(scales).toEqual(["100%", "106.25%", "112.5%"]);
  for (let index = 1; index < scales.length; index += 1) {
    expect(Number.parseFloat(scales[index] ?? "")).toBeGreaterThan(
      Number.parseFloat(scales[index - 1] ?? "")
    );
  }
  for (const scale of scales) {
    expect(scale.endsWith("%")).toBe(true);
    expect(scale.endsWith("px")).toBe(false);
  }
});

test("applies a step to the document root", () => {
  const root = memoryRoot();

  expect(applyTextSize("large", root)).toBe(true);
  expect(root.style.fontSize).toBe("106.25%");

  expect(applyTextSize("larger", root)).toBe(true);
  expect(root.style.fontSize).toBe("112.5%");

  // Standard is an explicit 100%, so choosing it again restores the default.
  expect(applyTextSize("standard", root)).toBe(true);
  expect(root.style.fontSize).toBe("100%");
});

test("launch applies what is stored and falls back when the store is blocked", () => {
  const seeded = memoryStorage({
    [M1_PREFERENCES_STORAGE_KEY]: stored({ schema: 1, textSize: "larger" })
  });
  const seededRoot = memoryRoot();

  expect(applyStoredPreferences(seeded, seededRoot)).toBe("larger");
  expect(seededRoot.style.fontSize).toBe("112.5%");

  const blockedRoot = memoryRoot();
  expect(applyStoredPreferences(null, blockedRoot)).toBe("standard");
  expect(blockedRoot.style.fontSize).toBe("100%");
});

test("a root that refuses the write is not fatal", () => {
  const root = memoryRoot();
  Object.defineProperty(root.style, "fontSize", {
    set: () => {
      throw new Error("read-only");
    }
  });

  expect(applyTextSize("large", root)).toBe(false);
  expect(applyTextSize("large", null)).toBe(false);
});

test("an unknown step is ignored rather than applied", () => {
  const root = memoryRoot();

  expect(applyTextSize("huge" as never, root)).toBe(false);
  expect(root.style.fontSize).toBe("");
});
