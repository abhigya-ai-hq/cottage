import { expect, test } from "bun:test";
import { fileTypeInfo, highlightedText } from "./fileLanguage";

test("file names map to a family, a short label, and a language", () => {
  expect(fileTypeInfo("package.json")).toEqual({
    family: "json",
    label: "JSON",
    language: "json"
  });
  expect(fileTypeInfo("main.cpp")).toEqual({ family: "code", label: "C++", language: "cpp" });
  expect(fileTypeInfo("notes.md")).toEqual({
    family: "markdown",
    label: "MD",
    language: null
  });
  expect(fileTypeInfo("photo.PNG").family).toBe("image");
  expect(fileTypeInfo("report.pdf").label).toBe("PDF");
  expect(fileTypeInfo("Makefile").label).toBe("");
});

test("highlighting marks keywords and escapes the source", () => {
  const json = highlightedText('{"a": 1}', "json");
  expect(json).toContain("hljs-");
  expect(json).toContain("a");
  const cpp = highlightedText("int main() { return 0; }", "cpp");
  expect(cpp).toContain("hljs-");
  expect(highlightedText("plain", null)).toBeNull();
});
