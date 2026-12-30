/**
 * Shared spoken-word highlight state.
 *
 * One store publishes which reply target is speaking and which word ordinal is
 * active. Read aloud and voice mode both write into it; the surface subscribes
 * once per rendered reply.
 */

export const SPOKEN_WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

export interface SpokenHighlightState {
  readonly targetId: string | null;
  readonly word: number;
}

export interface SpokenHighlightStoreShape {
  subscribe(listener: () => void): () => void;
  snapshot(): SpokenHighlightState;
  begin(targetId: string): void;
  setWord(targetId: string, word: number): void;
  end(targetId: string): void;
}

const IDLE: SpokenHighlightState = { targetId: null, word: 0 };

export class SpokenHighlightStore implements SpokenHighlightStoreShape {
  private state: SpokenHighlightState = IDLE;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): SpokenHighlightState => this.state;

  begin(targetId: string): void {
    this.write({ targetId, word: 0 });
  }

  setWord(targetId: string, word: number): void {
    const next = Math.max(0, Math.floor(word));
    const owner = this.state.targetId;
    if (owner === null) {
      this.write({ targetId, word: next });
      return;
    }
    if (owner !== targetId || this.state.word === next) return;
    this.write({ targetId, word: next });
  }

  end(targetId: string): void {
    if (this.state.targetId !== targetId) return;
    this.write(IDLE);
  }

  private write(next: SpokenHighlightState): void {
    if (this.state.targetId === next.targetId && this.state.word === next.word) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}

export const spokenHighlight = new SpokenHighlightStore();

export function wordStarts(text: string): readonly number[] {
  const starts: number[] = [];
  const pattern = new RegExp(SPOKEN_WORD_PATTERN.source, "gu");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    starts.push(match.index);
  }
  return starts;
}

export function countSpokenWords(text: string): number {
  return wordStarts(text).length;
}

export function wordAtChar(text: string, charIndex: number): number {
  const starts = wordStarts(text);
  let found = 0;
  for (let index = 0; index < starts.length; index += 1) {
    if (starts[index] <= charIndex) found = index;
    else break;
  }
  return found;
}

export function wordsBeforeSegment(segments: readonly string[], index: number): number {
  const limit = Math.max(0, Math.min(segments.length, Math.floor(index)));
  let total = 0;
  for (let position = 0; position < limit; position += 1) {
    total += countSpokenWords(segments[position]);
  }
  return total;
}
