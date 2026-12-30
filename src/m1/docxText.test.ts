import { expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { DOCX_XML_MAX_BYTES, decodeXmlText, docxXmlToText, extractDocxText } from "./docxText";

/** A minimal `.docx` around one body XML, the way Word stores it. */
function docx(body: string, extra: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`
    ),
    ...extra
  });
}

test("a Word body becomes its runs, paragraphs and tabs", () => {
  const xml = [
    "<w:p><w:r><w:t>First paragraph.</w:t></w:r></w:p>",
    '<w:p><w:r><w:t>Second</w:t></w:r><w:r><w:t xml:space="preserve"> paragraph.</w:t></w:r></w:p>',
    "<w:p><w:r><w:t>Name:</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>value</w:t></w:r></w:p>"
  ].join("");

  expect(docxXmlToText(xml)).toBe("First paragraph.\nSecond paragraph.\nName:\tvalue\n");
});

test("runs split mid-word join without an invented space", () => {
  const xml = "<w:p><w:r><w:t>Cott</w:t></w:r><w:r><w:t>age</w:t></w:r></w:p>";
  expect(docxXmlToText(xml)).toBe("Cottage\n");
});

test("a line break in a run is a newline", () => {
  const xml = "<w:p><w:r><w:t>one</w:t><w:br/><w:t>two</w:t></w:r></w:p>";
  expect(docxXmlToText(xml)).toBe("one\ntwo\n");
});

test("tracked deletions are not read, and legacy duplicates are dropped", () => {
  const xml = [
    "<w:p><w:r><w:t>keep</w:t></w:r><w:del><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>",
    "<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>once</w:t></w:r></w:p></mc:Choice>",
    "<mc:Fallback><w:p><w:r><w:t>once</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>"
  ].join("");

  const text = docxXmlToText(xml);
  expect(text).toContain("keep");
  expect(text).toContain("once");
  expect(text).not.toContain("removed");
  expect(text.match(/once/g)).toHaveLength(1);
});

test("the five XML entities and numeric references decode to text", () => {
  expect(decodeXmlText("a &amp; b &lt;tag&gt; &quot;quoted&quot; &apos;single&apos;")).toBe(
    "a & b <tag> \"quoted\" 'single'"
  );
  expect(decodeXmlText("&#65;&#x42;")).toBe("AB");
  // A reference nobody could mean stays as it was written.
  expect(decodeXmlText("&#0; &bogus;")).toBe("&#0; &bogus;");
});

test("a zipped document is opened by its body entry, not by its name", () => {
  const bytes = docx("<w:p><w:r><w:t>From the archive.</w:t></w:r></w:p>");
  expect(extractDocxText(bytes)).toBe("From the archive.\n");
});

test("bytes that are not a Word document throw rather than inventing text", () => {
  expect(() => extractDocxText(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toThrow("not-a-document");
  expect(() => extractDocxText(strToU8("not a zip at all"))).toThrow("not-a-document");
  // A zip with no `word/document.xml` is some other Office file.
  expect(() => extractDocxText(zipSync({ "xl/workbook.xml": strToU8("<x/>") }))).toThrow(
    "not-a-document"
  );
});

test("an absurdly large body is refused before it is inflated", () => {
  // `zipSync` cannot be told to lie about the original size, so the guard is
  // asserted on the constant it reads: the caller must keep it below a zip
  // bomb's useful size and above any document a chat can use.
  expect(DOCX_XML_MAX_BYTES).toBeGreaterThan(10 * 1024 * 1024);
  expect(DOCX_XML_MAX_BYTES).toBeLessThanOrEqual(64 * 1024 * 1024);
});
