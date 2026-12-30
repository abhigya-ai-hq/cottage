/**
 * Identifies a built Storybook by its bytes rather than by its checkout.
 *
 * The visual suite reuses a server that is already listening on its port, and a
 * server left behind by another checkout answers with whatever build it was
 * started on. On this host that produced "bimodal" captures: two runs of the
 * same story, one against the current bundle and one against an older one.
 *
 * `iframe.html` names the preview entry, and the preview bundle it loads is
 * `assets/iframe-*.js` plus `assets/iframe-*.css`. Those are the files the
 * running app actually executes, so any rebuild that changes what a story
 * renders changes at least one of them. `index.html` is only the manager shell
 * and `index.json` lists story ids without a content hash, so neither can tell
 * two differently rendered builds apart. Two checkouts of the same commit
 * produce the same stamp, which is the case where reuse is safe.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

/** Route the static server answers with its own stamp. */
export const BUILD_STAMP_PATH = "/__build-stamp";

/** The preview shell and every hashed chunk it loads, relative to the root. */
function previewFiles(root: string): string[] {
  let assets: string[] = [];

  try {
    assets = readdirSync(resolve(root, "assets"))
      .filter((name) => name.startsWith("iframe-"))
      .sort();
  } catch {
    assets = [];
  }

  return ["iframe.html", ...assets.map((name) => `assets/${name}`)];
}

export function buildStamp(root: string): string {
  const hash = createHash("sha256");

  for (const name of previewFiles(root)) {
    hash.update(name);
    try {
      hash.update(readFileSync(resolve(root, name)));
    } catch {
      hash.update("missing");
    }
  }

  return hash.digest("hex").slice(0, 16);
}
