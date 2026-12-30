/**
 * Splits a streaming Markdown document at top-level block boundaries so
 * completed blocks can stay mounted while only the active tail is parsed again.
 *
 * A boundary is a blank line followed by an unindented, non-list block while
 * no fenced code block or list is open. Anything that can change how earlier
 * blocks parse after the fact (reference definitions, display math, raw HTML
 * blocks) keeps the whole document as one chunk instead.
 */
const UNSAFE_FOR_SPLITTING = [
  /^ {0,3}\[[^\]\n]+\]:/m,
  /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[|\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t\n/>]|$))/m
];
const DISPLAY_MATH = /\\\[|\$\$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function isListMarkerLine(raw: string): boolean {
  if (THEMATIC_BREAK.test(raw)) return false;
  return LIST_MARKER.test(raw);
}

export function splitStreamingMarkdown(content: string): string[] {
  if (content === "") return [];
  if (DISPLAY_MATH.test(content) || UNSAFE_FOR_SPLITTING.some((pattern) => pattern.test(content))) {
    return [content];
  }

  let fenceChar: string | null = null;
  let fenceLength = 0;
  let inList = false;
  let hasContent = false;
  let precededByBlank = false;
  const boundaries: number[] = [];

  let cursor = 0;
  while (cursor < content.length) {
    const newline = content.indexOf("\n", cursor);
    const lineEnd = newline === -1 ? content.length : newline;
    const lineStart = cursor;
    const rawLine = content.slice(cursor, lineEnd);
    const raw = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    cursor = newline === -1 ? content.length : newline + 1;

    const blank = raw.trim() === "";
    if (fenceChar !== null) {
      const close = raw.match(FENCE_CLOSE);
      if (
        close !== null &&
        close[1] !== undefined &&
        close[1][0] === fenceChar &&
        close[1].length >= fenceLength
      ) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }

    if (blank) {
      if (hasContent) precededByBlank = true;
      continue;
    }

    if (precededByBlank) {
      const indented = /^[ \t]/.test(raw);
      const marker = isListMarkerLine(raw);
      const continuesList = inList && (indented || marker);
      if (!continuesList) {
        const last = boundaries.length === 0 ? 0 : boundaries[boundaries.length - 1]!;
        if (hasContent && lineStart > last) boundaries.push(lineStart);
        inList = false;
      }
      precededByBlank = false;
    }

    const open = raw.match(FENCE_OPEN);
    if (open !== null && open[1] !== undefined) {
      const run = open[1];
      const info = open[2] ?? "";
      const backtickInvalid = run[0] === "`" && info.includes("`");
      if (!backtickInvalid) {
        fenceChar = run[0] ?? null;
        fenceLength = run.length;
        hasContent = true;
        continue;
      }
    }

    if (isListMarkerLine(raw)) inList = true;
    hasContent = true;
  }

  if (boundaries.length === 0) return [content];

  const chunks: string[] = [];
  let start = 0;
  for (const boundary of boundaries) {
    chunks.push(content.slice(start, boundary));
    start = boundary;
  }
  chunks.push(content.slice(start));

  // Trailing blank lines render nothing; keep them with the last real block
  // so every chunk has visible content.
  while (chunks.length > 1 && chunks[chunks.length - 1]!.trim() === "") {
    const tail = chunks.pop()!;
    chunks[chunks.length - 1] = chunks[chunks.length - 1]! + tail;
  }
  return chunks;
}

/**
 * Masks fenced code blocks so inline repair never reads code as Markdown
 * delimiters. Returns whether a fence is still open at the end of the text.
 */
function maskFencedCode(text: string): { masked: string; openFence: boolean } {
  const lines = text.split("\n");
  const maskedLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLength = 0;
  for (const line of lines) {
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (fenceChar === null) {
      const open = raw.match(FENCE_OPEN);
      if (open !== null && open[1] !== undefined) {
        const run = open[1];
        const info = open[2] ?? "";
        if (!(run[0] === "`" && info.includes("`"))) {
          fenceChar = run[0] ?? null;
          fenceLength = run.length;
          maskedLines.push(" ".repeat(line.length));
          continue;
        }
      }
      maskedLines.push(line);
      continue;
    }
    const close = raw.match(FENCE_CLOSE);
    if (
      close !== null &&
      close[1] !== undefined &&
      close[1][0] === fenceChar &&
      close[1].length >= fenceLength
    ) {
      fenceChar = null;
      fenceLength = 0;
    }
    maskedLines.push(" ".repeat(line.length));
  }
  return { masked: maskedLines.join("\n"), openFence: fenceChar !== null };
}

function runLength(text: string, index: number, character: string): number {
  let end = index;
  while (end < text.length && text[end] === character) end += 1;
  return end - index;
}

function findClosingBackticks(text: string, start: number, length: number): number {
  let cursor = start;
  while (cursor < text.length) {
    if (text[cursor] !== "`") {
      cursor += 1;
      continue;
    }
    const run = runLength(text, cursor, "`");
    if (run === length) return cursor;
    cursor += run;
  }
  return -1;
}

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && /[\p{L}\p{N}]/u.test(character);
}

/**
 * Closes inline delimiters and destinations that are still open at the end of
 * a streaming prefix, so partial Markdown renders as its finished form instead
 * of flashing raw `**`, backticks, or link destinations. Only the open tail is
 * completed; balanced Markdown is returned unchanged. A fenced code block that
 * is still open is left alone because CommonMark already renders it.
 */
export function completeStreamingMarkdown(text: string): string {
  if (text === "") return text;
  const trailing = text.match(/\s+$/)?.[0] ?? "";
  const core = text.slice(0, text.length - trailing.length);
  if (core === "") return text;

  const { masked, openFence } = maskFencedCode(core);
  if (openFence) return text;

  const stack: string[] = [];
  let closing = "";
  let index = 0;
  while (index < masked.length) {
    const character = masked[index]!;
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "`") {
      const run = runLength(masked, index, "`");
      const close = findClosingBackticks(masked, index + run, run);
      if (close === -1) {
        closing = "`".repeat(run);
        index = masked.length;
        break;
      }
      index = close + run;
      continue;
    }
    if (character === "]" && masked[index + 1] === "(") {
      let depth = 1;
      let cursor = index + 2;
      let closed = false;
      while (cursor < masked.length && masked[cursor] !== "\n") {
        if (masked[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (masked[cursor] === "(") depth += 1;
        if (masked[cursor] === ")") {
          depth -= 1;
          if (depth === 0) {
            closed = true;
            cursor += 1;
            break;
          }
        }
        cursor += 1;
      }
      if (!closed) {
        const labelClosers = stack.slice().reverse().join("");
        return (
          core.slice(0, index) + labelClosers + core.slice(index) + ")".repeat(depth) + trailing
        );
      }
      index = cursor;
      continue;
    }
    if (character === "*" || character === "_" || character === "~") {
      const run = runLength(masked, index, character);
      let parts: string[] = [];
      if (character === "~") {
        if (run === 1) parts = ["~"];
        else if (run === 2) parts = ["~~"];
      } else if (run === 1) {
        parts = [character];
      } else if (run === 2) {
        parts = [character + character];
      } else if (run === 3) {
        parts = [character + character, character];
      }
      if (parts.length === 0) {
        index += run;
        continue;
      }

      const prev = index > 0 ? masked[index - 1] : undefined;
      const next = masked[index + run];
      // Markers inside a word are math or identifiers, not emphasis.
      if (isWordCharacter(prev) && isWordCharacter(next)) {
        index += run;
        continue;
      }
      const prevWhitespace = prev === undefined || /\s/.test(prev);
      const nextWhitespace = next === undefined || /\s/.test(next);
      let canOpen = !nextWhitespace;
      let canClose = !prevWhitespace;
      if (character === "_") {
        canOpen = canOpen && !isWordCharacter(prev);
        canClose = canClose && !isWordCharacter(next);
      }

      const matches =
        stack.length >= parts.length &&
        parts.every((part, offset) => stack[stack.length - parts.length + offset] === part);
      if (canClose && matches) {
        stack.length -= parts.length;
        index += run;
        continue;
      }
      if (canOpen) {
        for (const part of parts) stack.push(part);
      }
      index += run;
      continue;
    }
    index += 1;
  }

  for (let cursor = stack.length - 1; cursor >= 0; cursor -= 1) {
    closing += stack[cursor];
  }
  return core + closing + trailing;
}
