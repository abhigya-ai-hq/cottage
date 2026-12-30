#!/usr/bin/env bun
/**
 * Regenerate `src/m1/coreProxy/pinnedManifest.generated.ts` from the tracked
 * Nitro manifest, detached signature JSON, and release public key hex file.
 *
 *   bun scripts/generate-client-pins.ts
 *   bun scripts/generate-client-pins.ts --check
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CLIENT_PINS_GENERATED_PATH,
  readClientPinInputs,
  renderClientPinsModule
} from "./client-pins.ts";

const root = resolve(import.meta.dir, "..");
const expected = renderClientPinsModule(readClientPinInputs(root));
const target = resolve(root, CLIENT_PINS_GENERATED_PATH);

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {
    console.error(`client pins: missing generated module ${CLIENT_PINS_GENERATED_PATH}`);
    process.exit(1);
  }
  if (current !== expected) {
    console.error(
      `client pins: ${CLIENT_PINS_GENERATED_PATH} is out of date; run bun scripts/generate-client-pins.ts`
    );
    process.exit(1);
  }
  console.log("client pins: generated module is up to date");
} else {
  writeFileSync(target, expected);
  console.log(`client pins: wrote ${CLIENT_PINS_GENERATED_PATH}`);
}
