import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  APP_LICENSE,
  APP_NAME,
  APP_VERSION,
  LEGAL_DOCS,
  legalDoc,
  legalSaveNotice,
  type LegalDocId
} from "./legalDocs";

const ROOT = new URL("../../../", import.meta.url);

function rootFile(name: string): string {
  return readFileSync(new URL(name, ROOT), "utf8");
}

test("each legal document is the tracked file at the repository root", () => {
  const expected: ReadonlyArray<readonly [LegalDocId, string]> = [
    ["license", "LICENSE"],
    ["notice", "NOTICE"],
    ["thirdParty", "THIRD_PARTY_NOTICES.md"],
    ["upstream", "UPSTREAM.md"],
    ["dataFlows", "docs/data-flows.md"]
  ];
  expect(LEGAL_DOCS.map((doc) => doc.id)).toEqual(expected.map(([id]) => id));

  for (const [id, path] of expected) {
    const doc = legalDoc(id);
    expect(doc.text).toBe(rootFile(path));
    expect(doc.text.trim().length).toBeGreaterThan(0);
  }
});

test("legal document names are unique and safe file names", () => {
  const names = LEGAL_DOCS.map((doc) => doc.fileName);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) {
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");
    expect(name.startsWith(".")).toBe(false);
  }
});

test("the About metadata matches the package and Tauri app version", () => {
  const pkg = JSON.parse(rootFile("package.json")) as {
    name: string;
    version: string;
    license: string;
  };
  const tauri = JSON.parse(readFileSync(new URL("src-tauri/tauri.conf.json", ROOT), "utf8")) as {
    productName: string;
    version: string;
  };
  expect(APP_NAME).toBe(tauri.productName);
  expect(APP_VERSION).toBe(pkg.version);
  expect(APP_VERSION).toBe(tauri.version);
  expect(APP_LICENSE).toBe(pkg.license);
});

test("legal save notices name the document and never claim more than the platform did", () => {
  expect(legalSaveNotice({ status: "saved" }, "LICENSE")).toBe("Saved LICENSE.");
  expect(legalSaveNotice({ status: "shared" }, "NOTICE")).toBe("Shared NOTICE.");
  expect(legalSaveNotice({ status: "requested" }, "UPSTREAM.md")).toBe(
    "Downloading UPSTREAM.md. If nothing appears, check your browser's download settings."
  );
  expect(legalSaveNotice({ status: "cancelled" }, "LICENSE")).toBe(
    "Save cancelled. Nothing was written."
  );
  expect(legalSaveNotice({ status: "failed", reason: "blocked" }, "LICENSE")).toBe("blocked");
  expect(legalSaveNotice({ status: "failed", reason: "   " }, "LICENSE")).toBe(
    "Couldn't save the file. Try again."
  );
});
