/**
 * Strict JSON parser for signed build-time manifests and signatures.
 *
 * JSON.parse silently keeps the last duplicate object key. Signature inputs
 * must reject duplicates before any field is trusted, so this parser walks the
 * text once and reports duplicate keys, syntax errors, and trailing bytes.
 */
export function parseStrictJson(text: string): unknown {
  let index = 0;
  const length = text.length;

  const fail = (message: string): never => {
    throw new SyntaxError(`${message} at offset ${index}`);
  };

  const skipWhitespace = (): void => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) index += 1;
      else break;
    }
  };

  const parseString = (): string => {
    if (text[index] !== '"') fail("expected string");
    const start = index;
    index += 1;
    while (index < length) {
      const char = text[index]!;
      if (char === '"') {
        index += 1;
        const token = text.slice(start, index);
        try {
          return JSON.parse(token) as string;
        } catch {
          fail("invalid string");
        }
      }
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char.charCodeAt(0) < 0x20) fail("control character in string");
      index += 1;
    }
    return fail("unterminated string");
  };

  const parseValue = (): unknown => {
    skipWhitespace();
    if (index >= length) fail("unexpected end");
    const char = text[index]!;
    if (char === "{") return parseObject();
    if (char === "[") return parseArray();
    if (char === '"') return parseString();
    if (char === "t" && text.startsWith("true", index)) {
      index += 4;
      return true;
    }
    if (char === "f" && text.startsWith("false", index)) {
      index += 5;
      return false;
    }
    if (char === "n" && text.startsWith("null", index)) {
      index += 4;
      return null;
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(index));
    if (number !== null && number[0].length > 0) {
      const token = number[0];
      index += token.length;
      if (!Number.isFinite(Number(token))) fail("number out of range");
      return Number(token);
    }
    return fail("unexpected token");
  };

  const parseArray = (): unknown[] => {
    index += 1;
    const values: unknown[] = [];
    skipWhitespace();
    if (text[index] === "]") {
      index += 1;
      return values;
    }
    while (true) {
      values.push(parseValue());
      skipWhitespace();
      if (text[index] === ",") {
        index += 1;
        continue;
      }
      if (text[index] === "]") {
        index += 1;
        return values;
      }
      fail("expected comma or closing bracket");
    }
  };

  const parseObject = (): Record<string, unknown> => {
    index += 1;
    const value: Record<string, unknown> = {};
    skipWhitespace();
    if (text[index] === "}") {
      index += 1;
      return value;
    }
    while (true) {
      skipWhitespace();
      const key = parseString();
      if (Object.prototype.hasOwnProperty.call(value, key)) fail(`duplicate key "${key}"`);
      skipWhitespace();
      if (text[index] !== ":") fail("expected colon");
      index += 1;
      const item = parseValue();
      Object.defineProperty(value, key, {
        value: item,
        enumerable: true,
        writable: true,
        configurable: true
      });
      skipWhitespace();
      if (text[index] === ",") {
        index += 1;
        continue;
      }
      if (text[index] === "}") {
        index += 1;
        return value;
      }
      fail("expected comma or closing brace");
    }
  };

  const value = parseValue();
  skipWhitespace();
  if (index !== length) fail("trailing data");
  return value;
}
