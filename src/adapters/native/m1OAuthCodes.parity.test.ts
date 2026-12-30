/**
 * The Google callback allowlist is declared twice: Rust narrows the deep-link
 * codes and the TypeScript port turns them into fixed copy. Hand-maintaining
 * two lists drifts silently — a code on one side alone degrades to `unknown`
 * with no failing test. This reads the Rust source and fails when the lists
 * differ, in either direction.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { OAUTH_LINK_FAILURE_CODES, OAUTH_RETRY_CODES } from "./m1OAuthSignIn";

const RUST_SOURCE = readFileSync(
  new URL("../../../src-tauri/src/m1_auth.rs", import.meta.url),
  "utf8"
);

/** The string literals of a `const NAME: [&str; N] = [ … ];` declaration. */
function rustCodes(name: string): string[] {
  const declaration = new RegExp(String.raw`const ${name}: \[&str; \d+\] = \[([\s\S]*?)\];`).exec(
    RUST_SOURCE
  );
  if (declaration === null) throw new Error(`missing ${name} in m1_auth.rs`);
  return [...declaration[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

test("the linking and retry allowlists match between Rust and TypeScript", () => {
  const rustLink = rustCodes("OAUTH_LINK_FAILURE_CODES");
  const rustRetry = rustCodes("OAUTH_RETRY_CODES");

  // Counts first, so a duplicated literal cannot mask a missing code.
  expect(rustLink).toHaveLength(7);
  expect(rustRetry).toHaveLength(11);
  expect([...OAUTH_LINK_FAILURE_CODES] as string[]).toEqual(rustLink);
  expect([...OAUTH_RETRY_CODES] as string[]).toEqual(rustRetry);
});

test("the two allowlists do not overlap", () => {
  const shared = OAUTH_LINK_FAILURE_CODES.filter((code) =>
    (OAUTH_RETRY_CODES as readonly string[]).includes(code)
  );
  expect(shared).toEqual([]);
});
