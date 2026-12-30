import { expect, test } from "bun:test";
import { SseDecoder, SseProtocolError } from "./sse";

test("reassembles frames split at every byte boundary", () => {
  const payload = 'data: {"a":1}\r\n\r\ndata: {"b":2}\n\n: keep-alive\n\ndata: [DONE]\n\n';
  const expected = [{ data: '{"a":1}' }, { data: '{"b":2}' }, { data: "[DONE]" }];

  for (let split = 0; split <= payload.length; split += 1) {
    const decoder = new SseDecoder();
    const events = [
      ...decoder.push(payload.slice(0, split)),
      ...decoder.push(payload.slice(split))
    ];

    expect(events).toEqual(expected);
    expect(decoder.finish()).toEqual([]);
  }
});

test("joins multiple data lines and ignores comments and other fields", () => {
  const decoder = new SseDecoder();
  const events = decoder.push(
    "event: message\nid: 7\nretry: 1000\n: comment\ndata: first\ndata: second\n\n"
  );

  expect(events).toEqual([{ data: "first\nsecond" }]);
});

test("does not emit a frame until its blank line arrives", () => {
  const decoder = new SseDecoder();

  expect(decoder.push('data: {"a":1}')).toEqual([]);
  expect(decoder.push("\n")).toEqual([]);
  expect(decoder.push("\n")).toEqual([{ data: '{"a":1}' }]);
});

test("rejects a truncated final frame", () => {
  const decoder = new SseDecoder();
  decoder.push("data: [DONE]\n\n");

  expect(decoder.finish()).toEqual([]);

  const truncated = new SseDecoder();
  truncated.push('data: {"a":1}');
  expect(() => truncated.finish()).toThrow(SseProtocolError);
});
