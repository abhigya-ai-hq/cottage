/**
 * The stored bundled voice, as the two surfaces resolve it.
 *
 * The failure these tests pin is the cold start: the loop asks the port for its
 * voice table before the bundle's probe has answered, the port answers as the
 * platform voice with no table in it, and that answer must not be mistaken for
 * a final one about the build. A stored name is a choice the reader made, so it
 * has to resolve once the table actually arrives.
 */

import { describe, expect, test } from "bun:test";

import type { SpeechAvailabilityAnswer, SpeechOutput } from "@/ports/speech";
import { createBundledSpeakerOptions } from "./bundledSpeaker";

/** A port whose availability answer the test controls, and counts. */
function fakePort(answer: () => SpeechAvailabilityAnswer): {
  readonly port: SpeechOutput;
  asked: () => number;
} {
  let asked = 0;
  return {
    port: {
      async availability() {
        asked += 1;
        return answer();
      },
      async speak() {
        // Nothing to play: these tests read the options, not the audio.
      },
      stop() {
        // Idle.
      },
      isSpeaking() {
        return false;
      }
    },
    asked: () => asked
  };
}

describe("the table a stored bundled voice resolves against", () => {
  test("a table that was not reported yet is asked again once the answer lands", async () => {
    let time = 0;
    let answer: SpeechAvailabilityAnswer = { available: true, reason: null };
    const cold = fakePort(() => answer);
    const options = createBundledSpeakerOptions(
      () => cold.port,
      () => "am_michael",
      () => time
    );

    // The probe missed its bound, so the port answered as the platform voice:
    // available, with no table to resolve the stored name against.
    expect(await options()).toEqual({});
    expect(cold.asked()).toBe(1);

    // The bundle's answer arrives while the same binding still speaks.
    answer = {
      available: true,
      reason: null,
      voices: [
        { index: 0, name: "af_heart" },
        { index: 1, name: "am_michael" }
      ]
    };
    time += 1_000;
    expect(await options()).toEqual({ speaker: 1 });

    // A table, once reported, is kept: no further round trip per batch.
    expect(await options()).toEqual({ speaker: 1 });
    expect(cold.asked()).toBe(2);
  });

  test("a build that ships no bundled voice is asked once, not once per batch", async () => {
    let time = 0;
    const none = fakePort(() => ({ available: false, reason: "model-missing" }));
    const options = createBundledSpeakerOptions(
      () => none.port,
      () => null,
      () => time
    );

    for (let batch = 0; batch < 5; batch += 1) {
      expect(await options()).toEqual({});
      time += 5_000;
    }

    // The answer is final: this build has no bundle to resolve a name against.
    expect(none.asked()).toBe(1);
  });

  test("batches of one reply share the probe that is already in flight", async () => {
    let release: (value: SpeechAvailabilityAnswer) => void = () => undefined;
    const pending = new Promise<SpeechAvailabilityAnswer>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    const port: SpeechOutput = {
      availability() {
        asked += 1;
        return pending;
      },
      async speak() {},
      stop() {},
      isSpeaking() {
        return false;
      }
    };
    const options = createBundledSpeakerOptions(
      () => port,
      () => "af_heart",
      () => 0
    );

    const first = options();
    const second = options();
    release({ available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] });

    expect(await first).toEqual({ speaker: 0 });
    expect(await second).toEqual({ speaker: 0 });
    expect(asked).toBe(1);
  });
});
