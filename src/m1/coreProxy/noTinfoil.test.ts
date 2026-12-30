import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const activeFiles = [
  "src/m1/inference.ts",
  "src/m1/config.ts",
  "src/m1/attestation.ts",
  "src/m1/trustPin.ts",
  "src/m1/trustStatus.ts",
  "src/m1/M1Chat.tsx",
  ...readdirSync(new URL(".", import.meta.url))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => `src/m1/coreProxy/${name}`)
];

test("active M1 inference does not import Tinfoil's RouterHTTPClient or send legacy headers", () => {
  for (const file of activeFiles) {
    const source = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    expect(source).not.toContain("RouterHTTPClient");
    expect(source).not.toContain('from "tinfoil"');
    expect(source).not.toContain("from 'tinfoil'");
    expect(source).not.toContain("X-Tinfoil-Enclave-Url");
    expect(source).not.toContain("X-Tinfoil-Model");
  }
  const inference = readFileSync(new URL("../inference.ts", import.meta.url), "utf8");
  expect(inference).toContain("connectCoreProxy");
  expect(inference).not.toContain("connectTinfoilRouter");
});
