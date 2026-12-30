import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

for (const [name, language] of Object.entries({
  bash,
  cpp,
  css,
  go,
  javascript,
  json,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml
})) {
  hljs.registerLanguage(name, language);
}

/** Short, stable labels for a row's extension column. */
export type FileFamily =
  | "folder"
  | "json"
  | "code"
  | "markdown"
  | "data"
  | "image"
  | "pdf"
  | "other";

export interface FileTypeInfo {
  readonly family: FileFamily;
  /** A compact badge, or the empty string for a folder. */
  readonly label: string;
  /** A highlight.js language, when this file has one. */
  readonly language: string | null;
}

const CODE: Record<string, { label: string; language: string }> = {
  c: { label: "C", language: "cpp" },
  cc: { label: "C++", language: "cpp" },
  cpp: { label: "C++", language: "cpp" },
  cxx: { label: "C++", language: "cpp" },
  h: { label: "C", language: "cpp" },
  hpp: { label: "C++", language: "cpp" },
  go: { label: "Go", language: "go" },
  js: { label: "JS", language: "javascript" },
  jsx: { label: "JSX", language: "javascript" },
  ts: { label: "TS", language: "typescript" },
  tsx: { label: "TSX", language: "typescript" },
  py: { label: "Python", language: "python" },
  rs: { label: "Rust", language: "rust" },
  sh: { label: "Shell", language: "bash" },
  bash: { label: "Bash", language: "bash" },
  zsh: { label: "Shell", language: "bash" },
  css: { label: "CSS", language: "css" },
  html: { label: "HTML", language: "xml" },
  xml: { label: "XML", language: "xml" },
  svg: { label: "SVG", language: "xml" },
  sql: { label: "SQL", language: "sql" },
  yml: { label: "YAML", language: "yaml" },
  yaml: { label: "YAML", language: "yaml" }
};

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp"]);
const DATA = new Set(["csv", "tsv", "log", "toml", "ini"]);

/** The row identity and preview language for a file name. */
export function fileTypeInfo(name: string): FileTypeInfo {
  const extension = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (CODE[extension]) {
    return { family: "code", ...CODE[extension] };
  }
  if (extension === "json") return { family: "json", label: "JSON", language: "json" };
  if (extension === "md" || extension === "mdx") {
    return { family: "markdown", label: "MD", language: null };
  }
  if (IMAGES.has(extension)) {
    return { family: "image", label: extension.toUpperCase(), language: null };
  }
  if (extension === "pdf") return { family: "pdf", label: "PDF", language: null };
  if (DATA.has(extension)) {
    return { family: "data", label: extension.toUpperCase(), language: null };
  }
  return { family: "other", label: extension.toUpperCase().slice(0, 4), language: null };
}

/** Highlighted HTML, safe because hljs escapes the source before adding spans. */
export function highlightedText(text: string, language: string | null): string | null {
  if (language === null || !hljs.getLanguage(language)) return null;
  return hljs.highlight(text, { language }).value;
}
