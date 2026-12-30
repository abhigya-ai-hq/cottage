#!/usr/bin/env bun
/**
 * Advisory platform-check scanner.
 *
 * A platform check in a feature file is a parity fork even when it looks
 * harmless: it means the feature has a second state model that only one realm
 * reaches. The target is for `isTauri`, `isIOS`, `isNativeWebview`,
 * `documentExtractionTarget` and their siblings to live behind a port or
 * adapter, not inside a surface.
 *
 * This scanner is not a product gate. It records the current file -> symbol
 * counts in `scripts/parity-check-baseline.json` and reports additions. The
 * capability contract test is separate and hard: `ci.yml` runs `bun test`,
 * which includes `src/platform/parity.test.ts`.
 *
 *   bun run parity:check                  report and exit 0 (advisory)
 *   bun run parity:check --report         print every occurrence and exit 0
 *   bun run parity:check --fail-on-new    exit 1 when a check is added or grows
 *   bun run parity:check --strict         exit 1 while any occurrence remains
 *   bun run parity:check --update-baseline
 *                                         rewrite the scanner baseline deliberately
 *
 * Tests and stories are excluded: they assert a platform branch, they do not
 * ship one. Comments are excluded too because this reads the TypeScript AST,
 * not raw text.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import * as ts from "typescript";

const ROOT = resolve(import.meta.dir, "..");
const BASELINE_PATH = resolve(ROOT, "scripts/parity-check-baseline.json");
const BASELINE_LABEL = "scripts/parity-check-baseline.json";
const WARNING =
  "Scanner baseline (advisory, not a product gate): regenerate deliberately with `bun run parity:check --update-baseline`; do not hand-edit.";
const ROOTS = ["src/m1", "src/components"] as const;

/**
 * The detector lives inside the scanned roots. It is the boundary, not a
 * consumer fork, so exclude it explicitly; its consumers stay scanned.
 */
const EXCLUDED_FILES = new Set(["src/m1/nativeUrls.ts"]);

/**
 * The fixed inventory. A new platform symbol is invisible until it is added
 * here; see the blind-spot note in docs/parity.md.
 */
const CHECKS = [
  "isTauri",
  "isIOS",
  "isAndroid",
  "isMacOS",
  "isWindows",
  "isLinux",
  "isTauriDesktop",
  "isTauriMobile",
  "isNativeWebview",
  "isWeb",
  "isMobile",
  "isDesktop",
  "navigator.platform",
  "navigator.userAgent",
  "__TAURI_INTERNALS__",
  "exportTarget",
  "documentExtractionTarget"
] as const;

type Check = (typeof CHECKS)[number];

const IDENTIFIER_CHECKS = new Set<string>(CHECKS.filter((name) => !name.startsWith("navigator.")));

function checkFor(name: string): Check | null {
  return IDENTIFIER_CHECKS.has(name) ? (name as Check) : null;
}

/** `navigator.platform` and `navigator.userAgent` are property chains, not identifiers. */
function navigatorCheck(node: ts.PropertyAccessExpression): Check | null {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "navigator") return null;
  if (node.name.text === "platform") return "navigator.platform";
  if (node.name.text === "userAgent") return "navigator.userAgent";
  return null;
}

interface Occurrence {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly symbol: Check;
}

interface FileScan {
  readonly file: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly occurrences: readonly Occurrence[];
}

type Baseline = Record<string, Record<string, number>>;

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isSourceFile(name: string): boolean {
  if (!name.endsWith(".ts") && !name.endsWith(".tsx")) return false;
  if (/\.(test|spec|stories)\.tsx?$/.test(name)) return false;
  if (name.endsWith(".d.ts")) return false;
  return true;
}

function walk(directory: string, files: string[]): void {
  if (!existsSync(directory)) return;

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "fixtures") continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      walk(path, files);
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      files.push(path);
    }
  }
}

function scanFile(absolute: string): FileScan {
  const file = toPosix(relative(ROOT, absolute));
  const text = readFileSync(absolute, "utf8");
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

  const counts: Record<string, number> = {};
  const occurrences: Occurrence[] = [];

  const record = (symbol: Check, node: ts.Node): void => {
    counts[symbol] = (counts[symbol] ?? 0) + 1;
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    occurrences.push({
      file,
      line: position.line + 1,
      column: position.character + 1,
      symbol
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      const symbol = navigatorCheck(node);
      if (symbol !== null) record(symbol, node);
    }
    if (ts.isIdentifier(node)) {
      const symbol = checkFor(node.text);
      if (symbol !== null) record(symbol, node);
    }
    ts.forEachChild(node, visit);
  };

  visit(source);

  occurrences.sort((a, b) => a.line - b.line || a.column - b.column);
  return { file, counts, occurrences };
}

function readBaseline(): Baseline {
  if (!existsSync(BASELINE_PATH)) {
    console.warn(
      `warning: ${toPosix(relative(ROOT, BASELINE_PATH))} is missing; treating it as empty.`
    );
    return {};
  }

  const parsed: unknown = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${BASELINE_LABEL} must be an object of file -> symbol counts.`);
  }

  const baseline: Baseline = {};
  for (const [file, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (file.startsWith("_")) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`baseline entry for ${file} must be an object of symbol -> count.`);
    }
    const counts: Record<string, number> = {};
    for (const [symbol, count] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
        throw new Error(`baseline count for ${file} ${symbol} must be a non-negative integer.`);
      }
      if (count > 0) counts[symbol] = count;
    }
    if (Object.keys(counts).length > 0) baseline[file] = counts;
  }
  return baseline;
}

function serialiseBaseline(baseline: Baseline): string {
  const sorted: Record<string, unknown> = { _warning: WARNING };
  for (const file of Object.keys(baseline).sort()) {
    const counts: Record<string, number> = {};
    for (const symbol of Object.keys(baseline[file]).sort()) {
      counts[symbol] = baseline[file][symbol];
    }
    sorted[file] = counts;
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

interface Difference {
  readonly file: string;
  readonly symbol: string;
  readonly current: number;
  readonly previous: number;
}

function differences(
  current: Baseline,
  previous: Baseline
): {
  added: Difference[];
  closed: Difference[];
} {
  const added: Difference[] = [];
  const closed: Difference[] = [];

  for (const [file, counts] of Object.entries(current)) {
    for (const [symbol, count] of Object.entries(counts)) {
      const before = previous[file]?.[symbol] ?? 0;
      if (count > before) added.push({ file, symbol, current: count, previous: before });
    }
  }

  for (const [file, counts] of Object.entries(previous)) {
    for (const [symbol, count] of Object.entries(counts)) {
      const now = current[file]?.[symbol] ?? 0;
      if (now < count) closed.push({ file, symbol, current: now, previous: count });
    }
  }

  return { added, closed };
}

function printUsage(): void {
  console.log(`Usage: bun scripts/parity-check.ts [--report] [--fail-on-new] [--strict] [--update-baseline]

  --report           print every platform-check occurrence
  --fail-on-new      exit 1 when a check is added or its count grows
  --strict           exit 1 while any occurrence remains (the end-state gate)
  --update-baseline  rewrite ${BASELINE_LABEL} from this tree`);
}

function main(): number {
  const args = new Set(process.argv.slice(2));
  const allowed = new Set(["--report", "--fail-on-new", "--strict", "--update-baseline"]);

  for (const arg of args) {
    if (!allowed.has(arg)) {
      console.error(`unknown option: ${arg}\n`);
      printUsage();
      return 2;
    }
  }

  const report = args.has("--report");
  const failOnNew = args.has("--fail-on-new");
  const strict = args.has("--strict");
  const updateBaseline = args.has("--update-baseline");

  if ((strict || failOnNew) && updateBaseline) {
    console.error("--strict/--fail-on-new and --update-baseline cannot be combined.\n");
    return 2;
  }

  const files: string[] = [];
  for (const root of ROOTS) walk(resolve(ROOT, root), files);
  const scannedFiles = files
    .filter((file) => !EXCLUDED_FILES.has(toPosix(relative(ROOT, file))))
    .sort();

  const scans = scannedFiles.map(scanFile);
  const current: Baseline = {};
  const occurrences: Occurrence[] = [];

  for (const scan of scans) {
    if (Object.keys(scan.counts).length > 0) current[scan.file] = { ...scan.counts };
    occurrences.push(...scan.occurrences);
  }

  const bySymbol = new Map<Check, number>();
  for (const occurrence of occurrences) {
    bySymbol.set(occurrence.symbol, (bySymbol.get(occurrence.symbol) ?? 0) + 1);
  }

  console.log("Parity platform-check report");
  console.log(`Roots: ${ROOTS.join(", ")}`);
  console.log(`Production files scanned: ${scans.length}`);
  console.log(`Platform checks: ${occurrences.length} in ${Object.keys(current).length} file(s)`);

  if (bySymbol.size > 0) {
    console.log("\nBy symbol:");
    for (const symbol of CHECKS) {
      const count = bySymbol.get(symbol);
      if (count !== undefined) console.log(`  ${symbol.padEnd(24)} ${count}`);
    }
  }

  if (updateBaseline) {
    writeFileSync(BASELINE_PATH, serialiseBaseline(current));
    console.log(
      `\nBaseline written: ${Object.keys(current).length} file(s), ` +
        `${toPosix(relative(ROOT, BASELINE_PATH))}.`
    );
    return 0;
  }

  const baseline = readBaseline();
  const { added, closed } = differences(current, baseline);

  if (added.length > 0) {
    console.log("\nNew or grown since the baseline:");
    for (const difference of added) {
      const before = difference.previous === 0 ? "new" : `was ${difference.previous}`;
      console.log(`  ${difference.file}  ${difference.symbol} ${difference.current} (${before})`);
    }
  } else {
    console.log("\nNo new platform checks against the baseline.");
  }

  if (closed.length > 0) {
    console.log("\nClosed since the baseline — tighten the baseline with --update-baseline:");
    for (const difference of closed) {
      console.log(
        `  ${difference.file}  ${difference.symbol} ${difference.current} (was ${difference.previous})`
      );
    }
  }

  if (report) {
    console.log("\nOccurrences:");
    if (occurrences.length === 0) {
      console.log("  none");
    } else {
      for (const occurrence of occurrences) {
        console.log(
          `  ${occurrence.file}:${occurrence.line}:${occurrence.column}  ${occurrence.symbol}`
        );
      }
    }
  }

  console.log(
    `\nBaseline: ${toPosix(relative(ROOT, BASELINE_PATH))}` +
      " (file -> symbol counts, generated by --update-baseline, advisory)."
  );

  if (strict) {
    if (occurrences.length > 0) {
      console.error(
        `\nstrict: ${occurrences.length} platform check(s) remain. ` +
          "Move each behind a port/adapter (the detectors live in " +
          "src/utils/platform.ts and src/m1/nativeUrls.ts) or delete it."
      );
      return 1;
    }
    console.log("\nstrict: no platform checks remain.");
    return 0;
  }

  if (failOnNew) {
    if (added.length > 0) {
      console.error(
        `\nfail-on-new: ${added.length} new or grown platform check(s). ` +
          "Move them behind a port/adapter or update the baseline deliberately."
      );
      return 1;
    }
    console.log("\nfail-on-new: no new platform checks.");
    return 0;
  }

  console.log(
    "\nAdvisory: exit 0. A new check is visible above but does not block the pull request."
  );
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
