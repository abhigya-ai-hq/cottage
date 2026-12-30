import { describe, expect, test } from "bun:test";
import {
  VOICE_PERMISSION_COPY,
  VOICE_START_REFUSALS,
  voiceAnnouncement,
  voiceCopy,
  voiceTurnFailure
} from "./voiceCopy";

describe("voice turn failure copy", () => {
  test("a generic turn failure still invites a retry", () => {
    const copy = voiceTurnFailure("service-unavailable");
    expect(copy).toContain("still listening");
    expect(copy).not.toContain("microphone stopped");
  });

  test("a missing phrase does not invite a retry", () => {
    const copy = voiceTurnFailure("no-speech");
    expect(copy).toContain("didn't hear");
    expect(copy).toContain("try again");
  });

  test("a local decode failure says the turn could not be transcribed on this device", () => {
    const copy = voiceTurnFailure("decode-failed");
    expect(copy).toContain("on this device");
    expect(copy).toContain("still listening");
    expect(copy).not.toContain("microphone stopped");
    expect(copy).not.toContain("transcription service");
  });

  test("an active turn error is announced, not hidden behind Listening", () => {
    const copy = voiceTurnFailure("decode-failed");
    const announcement = voiceAnnouncement("listening", copy, false);
    expect(announcement).toContain(copy);
    expect(announcement).toContain("Listening");
  });
});

describe("voice permission copy", () => {
  const STATES = [
    ["listening", "Listening"],
    ["transcribing", "Hearing you"],
    ["thinking", "Thinking"],
    ["speaking", "Speaking"]
  ] as const;

  test("permission pending overrides every running state and mute", () => {
    for (const [state, copy] of STATES) {
      expect(voiceCopy(state, false)).toBe(copy);
      expect(voiceCopy(state, false, true)).toBe(VOICE_PERMISSION_COPY);
      expect(voiceCopy(state, true, true)).toBe(VOICE_PERMISSION_COPY);
      expect(voiceAnnouncement(state, null, false)).toBe(`Voice mode. ${copy}.`);
      expect(voiceAnnouncement(state, null, false, true)).toBe("Voice mode. Permission needed.");
      expect(voiceAnnouncement(state, null, true, true)).toBe("Voice mode. Permission needed.");
    }
  });

  test("a pending permission appends an error while off keeps its stopped copy", () => {
    expect(VOICE_PERMISSION_COPY).toBe("Permission needed");
    expect(voiceAnnouncement("thinking", "The turn stopped.", false, true)).toBe(
      "Voice mode. Permission needed. The turn stopped."
    );
    expect(voiceCopy("off", false, true)).toBe("Voice mode stopped");
    expect(voiceCopy("off", true, true)).toBe("Voice mode stopped");
    expect(voiceAnnouncement("off", null, false, true)).toBe("Voice mode stopped");
    expect(voiceAnnouncement("off", "Why it ended.", true, true)).toBe("Why it ended.");
  });
});

describe("voice refusal copy", () => {
  test("the no-render-reference refusal names the missing output route, not a voice", () => {
    const copy = VOICE_START_REFUSALS["no-render-reference"];
    // The phone reaches this code and ships no on-device voice: the old sentence
    // sent the reader looking for one. The requirement is a speaker whose
    // playback the shell can cancel its own reply against.
    expect(copy).not.toContain("on-device voice");
    expect(copy).toContain("speaker");
    expect(copy).toContain("cancel");
  });
});
