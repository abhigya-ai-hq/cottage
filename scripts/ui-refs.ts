#!/usr/bin/env bun
/**
 * Guard against silent reference-set rot.
 *
 * Three failures this catches, all of which happened or nearly did:
 *   1. Two stories render the same frame, so a "covered" state is not covered.
 *   2. A story was removed from REFERENCE_STORIES but its PNG stayed behind.
 *   3. The right number of files exists, but they are the wrong files:
 *      `ui-refs` validates the set by name, not just the count.
 *
 *   bun run ui:refs
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { REFERENCE_STORIES, REFERENCE_VIEWPORTS, THEMES } from "./ui-capture";

const DIR = resolve(process.cwd(), "docs/design/reference");

const expectedNames = new Set(
  REFERENCE_STORIES.flatMap((story) =>
    THEMES.flatMap((theme) =>
      REFERENCE_VIEWPORTS.map((viewport) => `${story}-${theme}-${viewport.name}.png`)
    )
  )
);

const files = readdirSync(DIR).filter((name) => name.endsWith(".png")).sort();
const failures: string[] = [];

const missing = [...expectedNames].filter((name) => !files.includes(name));
const unexpected = files.filter((name) => !expectedNames.has(name));

if (missing.length > 0) failures.push(`missing: ${missing.join(", ")}`);
if (unexpected.length > 0) failures.push(`unexpected: ${unexpected.join(", ")}`);

const byHash = new Map<string, string[]>();
for (const name of files) {
  const hash = createHash("sha256").update(readFileSync(resolve(DIR, name))).digest("hex");
  const group = byHash.get(hash) ?? [];
  group.push(name);
  byHash.set(hash, group);
}

for (const group of byHash.values()) {
  if (group.length > 1) failures.push(`identical frames: ${group.join(", ")}`);
}

console.log(`${files.length} reference images, ${byHash.size} distinct frames`);

if (failures.length > 0) {
  console.error(`\n${failures.length} reference problem(s):`);
  for (const failure of failures) console.error(`  ${failure}`);
  console.error("\nRegenerate with `bun run ui:update`.");
  process.exit(1);
}

console.log("Reference set is consistent.");
