import { expect, test } from "bun:test";
import {
  M1_INSTRUCTIONS_MAX,
  M1_INSTRUCTIONS_STORAGE_KEY,
  capInstructionText,
  clearInstructions,
  defaultInstruction,
  instructionText,
  readInstructions,
  systemInstruction,
  writeInstructions,
  type InstructionStorage
} from "./instructions";

const NOW = new Date(2026, 10, 30, 9, 30);
const DEFAULT_TEXT =
  "Today is 2026-11-30. Be direct and concise, and say when you are uncertain rather than guessing.";

interface MemoryStorage extends InstructionStorage {
  readonly values: Map<string, string>;
}

function memoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    }
  };
}

function stored(value: unknown): string {
  return JSON.stringify(value);
}

test("ships one short default that carries the local date", () => {
  expect(defaultInstruction(NOW)).toBe(DEFAULT_TEXT);
  expect(defaultInstruction(NOW).length).toBeLessThanOrEqual(300);
  expect(defaultInstruction(new Date(2026, 0, 1)).startsWith("Today is 2026-01-01.")).toBe(true);
});

test("reads the default when nothing is stored", () => {
  expect(readInstructions(memoryStorage())).toEqual({ kind: "default" });
  expect(systemInstruction(NOW, memoryStorage())).toBe(DEFAULT_TEXT);
});

test("round-trips a custom instruction through storage", () => {
  const storage = memoryStorage();

  expect(writeInstructions({ kind: "custom", text: "Answer in French." }, storage)).toBe(true);
  expect([...storage.values.keys()]).toEqual([M1_INSTRUCTIONS_STORAGE_KEY]);
  expect(M1_INSTRUCTIONS_STORAGE_KEY.startsWith("cottage.m1.")).toBe(true);
  expect(readInstructions(storage)).toEqual({ kind: "custom", text: "Answer in French." });
  expect(systemInstruction(NOW, storage)).toBe("Answer in French.");
});

test("round-trips the off state so it is not confused with the default", () => {
  const storage = memoryStorage();

  expect(writeInstructions({ kind: "none" }, storage)).toBe(true);
  expect(readInstructions(storage)).toEqual({ kind: "none" });
  expect(systemInstruction(NOW, storage)).toBe("");
});

test("survives a malformed stored value", () => {
  const malformed = [
    "{",
    "",
    "null",
    "42",
    "[]",
    '"a bare string"',
    stored({ kind: "custom" }),
    stored({ kind: "custom", text: 7 }),
    stored({ kind: "other", text: "hello" }),
    stored(null),
    stored(["custom", "hello"])
  ];

  for (const value of malformed) {
    const storage = memoryStorage({ [M1_INSTRUCTIONS_STORAGE_KEY]: value });
    expect(readInstructions(storage)).toEqual({ kind: "default" });
    expect(systemInstruction(NOW, storage)).toBe(DEFAULT_TEXT);
  }
});

test("treats an empty or whitespace-only override as no instructions", () => {
  const storage = memoryStorage();

  writeInstructions({ kind: "custom", text: "   \n " }, storage);

  expect(readInstructions(storage)).toEqual({ kind: "none" });
  expect(systemInstruction(NOW, storage)).toBe("");
  expect(instructionText({ kind: "none" }, NOW)).toBe("");
});

test("trims the override and caps it at the limit", () => {
  const storage = memoryStorage();
  const oversized = "x".repeat(M1_INSTRUCTIONS_MAX + 500);

  writeInstructions({ kind: "custom", text: `  ${oversized}  ` }, storage);
  expect(readInstructions(storage)).toEqual({
    kind: "custom",
    text: "x".repeat(M1_INSTRUCTIONS_MAX)
  });

  // A value written by another build, or edited by hand, is capped on read too.
  const handEdited = memoryStorage({
    [M1_INSTRUCTIONS_STORAGE_KEY]: stored({ kind: "custom", text: oversized })
  });
  expect(readInstructions(handEdited)).toEqual({
    kind: "custom",
    text: "x".repeat(M1_INSTRUCTIONS_MAX)
  });
});

test("caps by code point, so an emoji at the boundary is never split", () => {
  const atLimit = `${"x".repeat(M1_INSTRUCTIONS_MAX - 1)}😀`;
  expect(capInstructionText(atLimit)).toBe(atLimit);

  const overLimit = `${"x".repeat(M1_INSTRUCTIONS_MAX - 1)}😀y`;
  const capped = capInstructionText(overLimit);
  expect([...capped]).toHaveLength(M1_INSTRUCTIONS_MAX);
  expect(capped.endsWith("😀")).toBe(true);
  expect(capped).toBe(atLimit);
});

test("caps a stored emoji at the boundary without a broken surrogate", () => {
  const storage = memoryStorage();
  writeInstructions({ kind: "custom", text: `${"x".repeat(M1_INSTRUCTIONS_MAX - 1)}😀y` }, storage);

  const saved = readInstructions(storage);
  expect(saved.kind).toBe("custom");
  if (saved.kind !== "custom") return;
  expect(saved.text.endsWith("😀")).toBe(true);
  expect([...saved.text]).toHaveLength(M1_INSTRUCTIONS_MAX);
  // A UTF-16 slice at 2,000 units would leave a lone high surrogate here.
  expect(saved.text.charCodeAt(saved.text.length - 2)).toBe(0xd83d);
  expect(saved.text.charCodeAt(saved.text.length - 1)).toBe(0xde00);
});

test("reset removes the key instead of storing a default copy", () => {
  const storage = memoryStorage();
  writeInstructions({ kind: "custom", text: "Be terse." }, storage);

  expect(clearInstructions(storage)).toBe(true);
  expect(storage.values.size).toBe(0);
  expect(readInstructions(storage)).toEqual({ kind: "default" });
});

test("never throws when storage is missing or blocked", () => {
  expect(readInstructions(null)).toEqual({ kind: "default" });
  expect(systemInstruction(NOW, null)).toBe(DEFAULT_TEXT);
  expect(writeInstructions({ kind: "custom", text: "hello" }, null)).toBe(false);
  expect(clearInstructions(null)).toBe(false);

  const blocked: InstructionStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    }
  };
  expect(readInstructions(blocked)).toEqual({ kind: "default" });
  expect(writeInstructions({ kind: "custom", text: "hello" }, blocked)).toBe(false);
  expect(clearInstructions(blocked)).toBe(false);
});
