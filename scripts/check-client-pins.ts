#!/usr/bin/env bun
/**
 * Verify the generated client pin module is in sync with the tracked inputs.
 * With COTTAGE_RELEASE_BUILD=1 (or --release) also verify the signed release
 * pin and refuse placeholders, invalid signatures, or missing artifacts.
 * Normal/dev builds accept the placeholder pin and fail closed at runtime.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CLIENT_PINS_GENERATED_PATH,
  TEST_VECTOR_PUBLIC_KEY_HEX,
  readClientPinInputs,
  renderClientPinsModule
} from "./client-pins.ts";
import { verifySignedNitroManifest } from "../src/m1/coreProxy/nitro.ts";

const root = resolve(import.meta.dir, "..");
let inputs;
try {
  inputs = readClientPinInputs(root);
  const expected = renderClientPinsModule(inputs);
  const current = readFileSync(resolve(root, CLIENT_PINS_GENERATED_PATH), "utf8");
  if (current !== expected) {
    console.error(
      `client pins: ${CLIENT_PINS_GENERATED_PATH} is out of date; run bun scripts/generate-client-pins.ts`
    );
    process.exit(1);
  }
} catch (error) {
  console.error(`client pins: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const release = process.env.COTTAGE_RELEASE_BUILD === "1" || process.argv.includes("--release");
if (release) {
  try {
    if (inputs.publicKeyHex === TEST_VECTOR_PUBLIC_KEY_HEX) {
      throw new Error("release pin uses the public test-vector key");
    }
    const policy = verifySignedNitroManifest(inputs);
    console.log(
      `client pins: release manifest ${policy.measurement} (${policy.source_tag} @ ${policy.source_revision}) is signed and pinned`
    );
  } catch (error) {
    console.error(
      `client pins: release build requires a valid signed non-placeholder pin: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
} else {
  console.log("client pins: generated module is in sync (dev/placeholder build)");
}
