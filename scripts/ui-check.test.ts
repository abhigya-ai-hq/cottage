import { describe, expect, test } from "bun:test";
import { scanFile, type Violations } from "./ui-check";

/**
 * Fixtures for the static spacing scanner.
 *
 * The rule is a ratchet over source text, so the unit is a file: these fixtures
 * are class strings on the surfaces the rule is scoped to. `bun test` is rooted
 * at `src/`, so the package script runs this file explicitly.
 */

function scan(source: string, relPath = "src/m1/M1Chat.tsx"): Violations {
  const store: Violations = new Map();
  scanFile(store, relPath, source);
  return store;
}

function record(store: Violations, rule: string, relPath = "src/m1/M1Chat.tsx") {
  return store.get(rule)?.get(relPath);
}

const ALLOWED = `
export function Fixture() {
  return (
    <div className="flex flex-col gap-1 gap-2 gap-3 gap-4 gap-6 gap-8 px-3 py-2 p-4 space-y-2">
      <div className="pb-[env(safe-area-inset-bottom)]" />
    </div>
  );
}
`;

const REJECTED = `
export function Fixture() {
  return (
    <div className="gap-0.5 gap-1.5 gap-2.5 gap-3.5 gap-5 gap-7 gap-9 gap-10 gap-11 gap-20 gap-40" />
  );
}
`;

describe("display-weight selector", () => {
  /**
   * The selector of the first rule in a file has no previous `}` to stop at.
   * `enclosingSelector` must start at the floor in that case, not one character
   * past it: the old `Math.max(previous + 1, floor + 1)` sliced the leading
   * `h` off `h2` and reported the display weight as an off-scale violation.
   */
  test("reads a display heading at the very start of a file", () => {
    const source = "h2 {\n  font-weight: 700;\n}\n";
    expect(record(scan(source, "src/m1/m1.css"), "font-weight", "src/m1/m1.css")).toBeUndefined();
  });

  test("still rejects 700 on a non-display heading at the start of a file", () => {
    const source = "h4 {\n  font-weight: 700;\n}\n";
    expect(record(scan(source, "src/m1/m1.css"), "font-weight", "src/m1/m1.css")?.count).toBe(1);
  });
});

describe("layout-spacing", () => {
  test("accepts the six scale steps and computed geometry", () => {
    const store = scan(ALLOWED);
    expect(record(store, "layout-spacing")).toBeUndefined();
  });

  test("rejects every off-scale step", () => {
    const entry = record(scan(REJECTED), "layout-spacing");
    expect(entry?.count).toBe(11);
    expect([...(entry?.values.keys() ?? [])].sort()).toEqual([
      "10px",
      "14px",
      "160px",
      "20px",
      "28px",
      "2px",
      "36px",
      "40px",
      "44px",
      "6px",
      "80px"
    ]);
  });

  test("rejects an arbitrary px value even when it lands on a step", () => {
    const entry = record(
      scan(`<div className="gap-[16px] px-[13px] pt-[14px] gap-[44px]" />`),
      "layout-spacing"
    );
    expect(entry?.count).toBe(4);
    expect([...(entry?.values.keys() ?? [])].sort()).toEqual(["13px", "14px", "16px", "44px"]);
  });

  test("rejects logical longhands and important arbitrary forms", () => {
    const source = `
      <div className="[padding-inline:10px] [padding-block:10px] [margin-inline:10px] [margin-block:10px] [padding-inline-start:13px] [margin-block-end:13px] [gap:10px!important] [gap:16px]!" />
      <div style={{ paddingInlineStart: 13, marginBlockEnd: 13 }} />
      <div style={{ gap: "10px !important" }} />
    `;
    const entry = record(scan(source), "layout-spacing");
    expect(entry?.count).toBe(11);
    const uses = (key: string): number | undefined => entry?.values.get(key)?.uses;
    expect(uses("10px")).toBe(6);
    expect(uses("13px")).toBe(4);
    expect(uses("16px")).toBe(1);
  });

  test("rejects arbitrary spacing properties, including on-scale values", () => {
    const source = `<div className="[gap:10px] [padding:13px] [row-gap:9px] [column-gap:10px] [gap:16px]" />`;
    const entry = record(scan(source), "layout-spacing");
    expect(entry?.count).toBe(5);
    expect([...(entry?.values.keys() ?? [])].sort()).toEqual([
      "10px",
      "13px",
      "16px",
      "9px"
    ]);
    expect([...(entry?.values.values() ?? [])].find((value) => value.key === "10px")?.uses).toBe(2);
  });

  test("rejects inline spacing declarations, including on-scale values", () => {
    const source = `
      <div style={{ gap: 10, padding: 13 }} />
      <div style={{ margin: 7, marginTop: "9px", gap: 16 }} />
    `;
    const entry = record(scan(source), "layout-spacing");
    expect(entry?.count).toBe(5);
    expect([...(entry?.values.keys() ?? [])].sort()).toEqual([
      "10px",
      "13px",
      "16px",
      "7px",
      "9px"
    ]);
  });

  test("lets computed inline geometry through", () => {
    const source = `
      <div style={{ padding: "env(safe-area-inset-bottom)", gap: "50%" }} />
      <div style={{ gap: 0, margin: "calc(1rem + 2px)" }} />
    `;
    expect(record(scan(source), "layout-spacing")).toBeUndefined();
  });

  test("lets an arbitrary property with computed geometry through", () => {
    const source = `<div className="[gap:calc(1rem+2px)] [padding:env(safe-area-inset-bottom)]" />`;
    expect(record(scan(source), "layout-spacing")).toBeUndefined();
  });

  test("does not read inline styles outside the scoped files", () => {
    const source = `<div style={{ gap: 10 }} />`;
    expect(record(scan(source, "src/m1/M1App.tsx"), "layout-spacing", "src/m1/M1App.tsx")).toBeUndefined();
  });

  test("lets calc, env and viewport geometry through as layout constants", () => {
    const source = `<div className="pb-[calc(env(safe-area-inset-bottom)+12px)] gap-[18vh]" />`;
    expect(record(scan(source), "layout-spacing")).toBeUndefined();
  });

  test("ignores a utility named in a comment", () => {
    const source = `// gap-5 is wrong\nexport const x = 1;`;
    expect(record(scan(source), "layout-spacing")).toBeUndefined();
  });

  test("stays scoped to the files this delivery fixes", () => {
    const source = `<div className="gap-5" />`;
    expect(record(scan(source, "src/m1/M1App.tsx"), "layout-spacing", "src/m1/M1App.tsx")).toBeUndefined();
    expect(
      record(scan(source, "src/m1/chat/M1Turn.tsx"), "layout-spacing", "src/m1/chat/M1Turn.tsx")
        ?.count
    ).toBe(1);
  });

  test("leaves margin semantics unchanged", () => {
    const store = scan(`<div className="mt-2 mt-5" />`);
    const margins = record(store, "margin-spacing");
    expect(margins?.count).toBe(2);
    expect([...(margins?.values.keys() ?? [])].sort()).toEqual(["20px", "8px"]);
    expect(record(store, "layout-spacing")).toBeUndefined();
  });
});
