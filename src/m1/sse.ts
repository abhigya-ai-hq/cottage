/**
 * A small Server-Sent Events decoder for chat-completion streams.
 *
 * It keeps the framing rules this client needs: events are separated by a
 * blank line, several `data:` lines in one event are joined with newlines, and
 * comments and other fields are ignored. It does not follow the `retry:`
 * reconnect behaviour: a chat completion is one request, so a broken or
 * truncated stream must fail closed instead of reconnecting.
 */

export class SseProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SseProtocolError";
  }
}

export interface SseEvent {
  readonly data: string;
}

function eventData(block: string): string | null {
  const data: string[] = [];

  for (const line of block.split(/\r?\n/)) {
    if (line === "" || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;

    let value = line.slice("data:".length);
    if (value.startsWith(" ")) value = value.slice(1);
    data.push(value);
  }

  return data.length === 0 ? null : data.join("\n");
}

export class SseDecoder {
  private buffer = "";

  /** Consumes one decoded chunk and returns the events it completed. */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    for (;;) {
      const separator = /\r?\n\r?\n/.exec(this.buffer);
      if (separator === null) break;

      const block = this.buffer.slice(0, separator.index);
      this.buffer = this.buffer.slice(separator.index + separator[0].length);
      const data = eventData(block);
      if (data !== null) events.push({ data });
    }

    return events;
  }

  /**
   * Ends the stream. A final frame without its blank-line terminator is a
   * protocol error: accepting it would let a truncated JSON frame through.
   */
  finish(): SseEvent[] {
    if (this.buffer.trim() !== "") {
      throw new SseProtocolError("SSE stream ended before a frame was complete");
    }

    this.buffer = "";
    return [];
  }
}
