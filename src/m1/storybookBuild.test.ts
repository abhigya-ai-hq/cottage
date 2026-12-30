import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildStamp } from "../../scripts/storybook-build";

/**
 * The stamp has to follow the preview bundle, not the checkout.
 *
 * The manager shell and its story index name no build hash, so a stamp built
 * from them stays the same while the preview app changes. These write a
 * throwaway build and move the files the running app loads.
 */
function withBuild(mutate: (root: string) => void): [string, string] {
  const root = mkdtempSync(join(tmpdir(), "storybook-stamp-"));

  try {
    mkdirSync(join(root, "assets"));
    writeFileSync(
      join(root, "iframe.html"),
      '<script type="module" src="./assets/iframe-aaa.js"></script>' +
        '<link rel="stylesheet" href="./assets/iframe-bbb.css">'
    );
    writeFileSync(join(root, "assets", "iframe-aaa.js"), "console.log('preview');");
    writeFileSync(join(root, "assets", "iframe-bbb.css"), ".story{color:#111}");
    // The manager files are present and deliberately not what the stamp reads.
    writeFileSync(join(root, "index.html"), "<script src=common-manager-bundle.js></script>");
    writeFileSync(join(root, "index.json"), '{"entries":{}}');

    const before = buildStamp(root);
    mutate(root);

    return [before, buildStamp(root)];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the build stamp", () => {
  test("changes when a preview stylesheet changes", () => {
    const [before, after] = withBuild((root) => {
      appendFileSync(join(root, "assets", "iframe-bbb.css"), "\n");
    });

    expect(`${before} -> ${after} ${before === after ? "did not move" : "moved"}`).toBe(
      `${before} -> ${after} moved`
    );
  });

  test("changes when a preview script changes", () => {
    const [before, after] = withBuild((root) => {
      appendFileSync(join(root, "assets", "iframe-aaa.js"), "\n");
    });

    expect(before === after ? "the stamp stayed" : "the stamp moved").toBe("the stamp moved");
  });

  test("changes when the preview shell changes", () => {
    const [before, after] = withBuild((root) => {
      appendFileSync(join(root, "iframe.html"), "\n");
    });

    expect(before === after ? "the stamp stayed" : "the stamp moved").toBe("the stamp moved");
  });
});
