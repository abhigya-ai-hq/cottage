import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { VerificationReport, VerificationReportJSON } from "../coreProxy";

import { M1Chat, type M1ChatAgent } from "@/m1/M1Chat";
import { ChatFailure, streamM1Chat, type M1Connection } from "@/m1/inference";
import type { AgentCommands } from "@/m1/agentCommands";
import {
  writeConversations,
  type ConversationRecord,
  type ConversationStorage
} from "@/m1/conversationStore";
import type { M1Evolu } from "@/m1/evoluSchema";
import type { ContextMessage, Message } from "@/m1/session";
import type { AgentEventSource } from "@/m1/useAgentHistory";
import { createDictation, type DictationPort, type DictationStreamEvent } from "@/m1/dictation";
import type { AuthPort } from "@/ports/auth";
import type { SpeechOutput } from "@/ports/speech";
import { spokenHighlight } from "@/m1/spoken/highlight";
import type { VoiceLoopState } from "@/m1/voiceLoop";
import { VOICE_TURN_PENDING, voiceChatAvailable } from "@/m1/voice/useM1VoiceLoop";

/**
 * The full turn through the app, with the microphone and the speaker replaced
 * by doubles. There is no audio hardware in this environment, so nothing here
 * claims a live spoken turn was measured: it measures the wiring between the
 * loop, the chat's send, and the surface.
 */

const CODE_DIGEST = "a3".repeat(32);

const fixtureReport: VerificationReportJSON = {
  schema_version: 1,
  steps: [
    { layer: "envelope", status: "passed" },
    { layer: "provenance", status: "passed" },
    { layer: "quote", status: "passed" },
    { layer: "policy", status: "passed" }
  ],
  verified_facts: {
    config_repo: "tinfoilsh/confidential-model-router",
    code_digest: CODE_DIGEST,
    code_tag: "v2.0.0",
    code_measurement: { platform: "sev-snp", launch: "1f".repeat(48) },
    enclave_measurement: { platform: "sev-snp", launch: "7c".repeat(48) },
    runtime: {
      source: "endorsement",
      repo: "tinfoilsh/confidential-model-router",
      tag: "v2.0.0",
      digest: CODE_DIGEST
    },
    crypto_material: [
      { id: "hpke", format: "application/vnd.tinfoil.key.x25519-hpke.v1", data: "12".repeat(32) },
      {
        id: "tls",
        format: "application/vnd.tinfoil.key.spki-sha256.v1",
        data: "34".repeat(32)
      }
    ],
    freshness_expires_at: "2099-01-01T00:00:00.000Z"
  },
  metadata: {
    verified_at: "2026-11-27T12:00:00.000Z",
    verifier: { name: "@tinfoilsh/verifier", version: "2.0.0-rc.6" },
    host: "inference.tinfoil.sh"
  }
};

const verification = {
  metadata: {
    verifiedAt: "2026-11-27T12:00:00.000Z",
    host: "inference.tinfoil.sh"
  },
  steps: fixtureReport.steps,
  verifiedFacts: {},
  toJSON: () => fixtureReport
} as unknown as VerificationReport;

const connection = {
  client: {
    baseURL: "http://localhost:8080/",
    ensureVerified: async () => verification,
    fetch: async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gpt-oss-120b",
                name: "GPT-OSS 120B",
                type: "chat",
                context_window: 131_072,
                reasoning: true,
                supported_efforts: ["low", "medium", "high"]
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    },
    close: async () => {}
  },
  host: "inference.tinfoil.sh",
  baseURL: "http://localhost:8080/",
  proxyUrl: "http://localhost:8080/",
  report: verification
} as unknown as M1Connection;

/** The same shape the auth adapter mints; nothing here verifies the signature. */
function entitlementToken(_entitled: boolean, marker = "user-1"): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: marker,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

const auth: AuthPort = {
  getSession: async () => ({ userId: "user-1", entitled: true }),
  mintToken: async () => entitlementToken(true),
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

/** The one storage a successful reply needs; a null store is a failed save. */
class MemoryStorage implements ConversationStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await act(async () => {
      await tick();
    });
    if (!predicate()) await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function finishSpeechUntil(
  speech: ReturnType<typeof fakeSpeech>,
  tree: ReactTestRenderer,
  state: VoiceLoopState,
  latest = false
): Promise<void> {
  const deadline = Date.now() + 4000;
  while (surfaceState(tree) !== state) {
    if (Date.now() >= deadline) break;
    await act(async () => {
      if (speech.speech.isSpeaking()) {
        if (latest) speech.finishLatest();
        else speech.finish();
      }
      await tick();
    });
    if (surfaceState(tree) !== state) await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fakeDictation() {
  const calls: string[] = [];
  let answer = "";
  const listeners = new Set<(event: DictationStreamEvent) => void>();

  const port: DictationPort = {
    status: async () => ({ available: true, code: null }),
    start: async () => {
      calls.push("start");
    },
    stop: async () => ({ text: answer, capped: false }),
    cancel: async () => {
      calls.push("cancel");
    },
    startStream: async () => {
      calls.push("startStream");
    },
    stopStream: async () => {
      calls.push("stopStream");
      return answer;
    },
    cancelStream: async () => {
      calls.push("cancelStream");
    },
    onTranscript: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };

  return {
    engine: createDictation(() => port),
    calls,
    answers(text: string) {
      answer = text;
    },
    emit(event: DictationStreamEvent) {
      for (const listener of [...listeners]) listener(event);
    }
  };
}

function fakeSpeech() {
  const spoken: string[][] = [];
  const stops: number[] = [];
  const waiting: Array<() => void> = [];

  const speech: SpeechOutput = {
    availability: async () => ({ available: true, reason: null }),
    speak(segments) {
      spoken.push([...segments]);
      return new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    },
    stop() {
      stops.push(1);
      // The port contract: a stop settles whatever was still speaking so the
      // loop can move on to a continued reply or the next turn.
      for (const resolve of waiting.splice(0)) resolve();
    },
    isSpeaking: () => waiting.length > 0
  };

  return {
    speech,
    spoken,
    stops,
    finish() {
      const next = waiting.shift();
      next?.();
    },
    /** Ends the newest utterance, past any earlier one a cut left unsettled. */
    finishLatest() {
      const next = waiting.pop();
      next?.();
    }
  };
}

type StreamCall = {
  text: string;
  /** The context exactly as the request carried it, including any cut note. */
  context?: readonly ContextMessage[];
  emit: (delta: string) => void;
  done: () => void;
};

/**
 * The chat's stream, doubled. It records the prompt and hands the test the
 * taps the send passed it, which is how the reply reaches the voice loop.
 */
function fakeStream() {
  const calls: StreamCall[] = [];
  // The real stream answers when the last delta has arrived, so the reply's end
  // and the loop's `onDone` are the same event. The double holds its promise
  // until the test says the reply is finished.
  const streamChat: typeof streamM1Chat = (_client, context, model, options) =>
    new Promise((resolve) => {
      const prompt = [...context].reverse().find((entry) => entry.role === "user");
      let text = "";
      calls.push({
        text: typeof prompt?.content === "string" ? prompt.content : "",
        context: [...context],
        emit: (delta) => {
          text += delta;
          options?.onDelta?.(delta);
        },
        done: () => resolve({ text, model })
      });
    });
  return { calls, streamChat };
}

function button(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function buttonWithText(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => visibleText(node) === label);
}

async function typeInto(tree: ReactTestRenderer, text: string): Promise<void> {
  const textarea = tree.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: text } });
  });
}

function draftValue(tree: ReactTestRenderer): string {
  return tree.root.findByType("textarea").props.value as string;
}

/** A stored conversation, so the chat opens on the id the agent run names. */
function storedConversation(
  id: string,
  options: { unanswered?: boolean } = {}
): ConversationRecord {
  const createdAt = "2026-12-03T14:00:00.000Z";
  const messages: Message[] = [
    {
      id: `${id}-user`,
      conversationId: id,
      role: "user",
      text: "an earlier question",
      createdAt,
      deviceId: "device",
      status: "complete"
    }
  ];
  if (options.unanswered !== true) {
    messages.push({
      id: `${id}-assistant`,
      conversationId: id,
      role: "assistant",
      text: "an earlier reply",
      createdAt: "2026-12-03T14:01:00.000Z",
      deviceId: "device",
      status: "complete"
    });
  }
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt,
    messages
  };
}

/** The channels one live turn listens to, and a way to drive them. */
function fakeAgentSource(): {
  source: AgentEventSource;
  emit: (channel: string, payload: unknown) => void;
} {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const source: AgentEventSource = {
    async listen(channel, handler) {
      const set = handlers.get(channel) ?? new Set();
      set.add(handler);
      handlers.set(channel, set);
      return () => {
        set.delete(handler);
      };
    }
  };
  return {
    source,
    emit(channel, payload) {
      for (const handler of handlers.get(channel) ?? []) handler(payload);
    }
  };
}

/** The agent the desktop shell supplies: prompts are recorded, nothing runs. */
function fakeAgent() {
  const prompts: Array<{ conversationId: string; text: string }> = [];
  const permissionReplies: Array<{
    conversationId: string;
    requestId: string;
    confirmed: boolean;
    remember: boolean;
  }> = [];
  const source = fakeAgentSource();
  // The status names no session model: this stub only drives the run's events,
  // so nothing here claims a model the composer would have to compare against.
  const status = {
    running: true,
    queued: false,
    consentRequired: false,
    model: null,
    effort: null
  } as never;
  const commands: AgentCommands = {
    start: async () => ({ running: true, consentRequired: false }) as never,
    prompt: async (conversationId, text) => {
      prompts.push({ conversationId, text });
    },
    cancel: async () => {},
    stop: async () => {},
    status: async () => status,
    consent: async () => {},
    permissionReply: async (conversationId, requestId, confirmed, remember) => {
      permissionReplies.push({ conversationId, requestId, confirmed, remember });
    },
    permissionModeGet: async () => "ask" as const,
    permissionModeSet: async (_conversationId, mode) => mode,
    grants: async () => [],
    grantAdd: async () => {},
    grantRemove: async () => {},
    grantsClear: async () => {}
  };
  const evolu = {
    async loadQuery() {
      return [];
    },
    getQueryRows() {
      return [];
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;
  const agent: M1ChatAgent = {
    commands,
    realm: "desktop",
    evolu,
    source: source.source
  };
  return { agent, prompts, permissionReplies, emit: source.emit };
}

/** A phone-shaped viewport for the duration of one test. */
function compactViewport(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: new URL("http://localhost/"),
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({
        matches: true,
        media: "",
        addEventListener: () => {},
        removeEventListener: () => {}
      })
    }
  });
  return () => {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", previous);
  };
}

async function renderChat(options: {
  dictation: ReturnType<typeof fakeDictation>;
  speech: ReturnType<typeof fakeSpeech>;
  stream: ReturnType<typeof fakeStream>;
  voiceChat?: boolean;
  streamPartner?: ReturnType<typeof fakeStream>;
  agent?: M1ChatAgent;
  records?: readonly ConversationRecord[];
}): Promise<ReactTestRenderer> {
  const conversationStorage = new MemoryStorage();
  if (options.records !== undefined) {
    writeConversations(conversationStorage, "user-1", options.records);
  }
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={auth}
        connect={async () => connection}
        streamChat={(options.streamPartner ?? options.stream).streamChat}
        storage={null}
        conversationStorage={conversationStorage}
        now={() => new Date("2026-12-03T14:32:00Z")}
        voiceChat={options.voiceChat ?? true}
        voiceDevices={{ dictation: options.dictation.engine, speech: options.speech.speech }}
        {...(options.agent === undefined ? {} : { agent: options.agent })}
      />,
      {
        createNodeMock: (element) =>
          element.type === "textarea" ? { focus: () => {}, style: {} } : null
      }
    );
    await tick();
  });
  return root;
}

function surfaceState(tree: ReactTestRenderer): VoiceLoopState | null {
  const surface = tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })[0];
  return surface === undefined ? null : (surface.props["data-state"] as VoiceLoopState);
}

function visibleText(instance: ReactTestInstance): string {
  let out = "";
  instance.children.forEach((child, index) => {
    const previous = instance.children[index - 1];
    if (index > 0 && typeof child !== "string" && typeof previous !== "string") {
      out += " ";
    }
    out += typeof child === "string" ? child : visibleText(child);
  });
  return out.replace(/\s+/g, " ").trim();
}

describe("a hands-free turn in the chat", () => {
  test("speak, send, hear the reply, and listen again", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    // The entry control is the only way in, and it names the mode.
    const entry = button(tree, "Voice mode");
    expect(entry).toBeDefined();
    expect(entry?.props["aria-pressed"]).toBe(false);

    await act(async () => {
      entry?.props.onClick();
      await tick();
    });

    expect(dictation.calls).toContain("startStream");
    expect(surfaceState(tree)).toBe("listening");
    expect(button(tree, "Voice mode")?.props["aria-pressed"]).toBe(true);

    dictation.answers("Book a table for two at seven.");
    await act(async () => {
      dictation.emit({
        committed: "Book a table for two at seven.",
        tentative: "",
        phase: "final"
      });
      await tick();
      await tick();
    });

    // The real send path carried the transcript, not the draft.
    expect(stream.calls).toHaveLength(1);
    expect(stream.calls[0]?.text).toBe("Book a table for two at seven.");
    expect(surfaceState(tree)).toBe("thinking");

    await act(async () => {
      stream.calls[0]?.emit("The Riverside has a ");
      stream.calls[0]?.emit("table at seven. ");
      await tick();
    });

    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken).toEqual([["The Riverside has a table at seven."]]);

    await act(async () => {
      stream.calls[0]?.done();
      await tick();
    });
    await finishSpeechUntil(speech, tree, "listening");

    expect(surfaceState(tree)).toBe("listening");
    expect(speech.spoken).toEqual([["The Riverside has a table at seven."]]);
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);

    // The stop control ends the mode and closes the microphone.
    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBeNull();
    expect(dictation.calls).toContain("cancelStream");
    expect(button(tree, "Voice mode")?.props["aria-pressed"]).toBe(false);

    tree.unmount();
  });

  test("a failed turn ends the mode instead of reopening the microphone", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    // A stream that fails after the prompt left: the chat keeps its own failure
    // note, and the voice mode must end rather than listen to silence.
    const failing: typeof streamM1Chat = async (_client, context) => {
      const prompt = [...context].reverse().find((entry) => entry.role === "user");
      stream.calls.push({
        text: typeof prompt?.content === "string" ? prompt.content : "",
        emit: () => {},
        done: () => {}
      });
      throw new ChatFailure("network", "network down");
    };
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: stream.calls, streamChat: failing }
    });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Read me the news.");
    await act(async () => {
      dictation.emit({ committed: "Read me the news.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // The chat's own note is the failure surface here, so the bar is gone and
    // the microphone never reopened behind it.
    expect(surfaceState(tree)).toBeNull();
    expect(visibleText(tree.root)).toContain("No reply");
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);
    expect(speech.stops.length).toBeGreaterThan(0);
    tree.unmount();
  });

  test("a phone build's gate reaches the control and the bar", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    // What a phone realm answers: the contract's limited cell and a shell that
    // streams dictation and speaks. The chat draws the mode from this value, so
    // the surface has no desktop-only branch of its own.
    const gate = voiceChatAvailable("android", () => true);
    expect(gate).toBe(true);
    const tree = await renderChat({ dictation, speech, stream, voiceChat: gate });

    expect(button(tree, "Voice mode")).toBeDefined();

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBeNull();
    expect(dictation.calls).toContain("cancelStream");
    tree.unmount();
  });

  test("on a compact screen the mode is the only live region and the orb row is gone", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    // A phone-shaped viewport. `useIsCompactLayout` is the one reader of the
    // viewport, so this is what the built 390 frame sees.
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        // Only the members this render reaches: a viewport query and the URL
        // the auth gate reads for a reset or verification token.
        location: new URL("http://localhost/"),
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({
          matches: true,
          media: "",
          addEventListener: () => {},
          removeEventListener: () => {}
        })
      }
    });

    try {
      const dictation = fakeDictation();
      const speech = fakeSpeech();
      const stream = fakeStream();
      const tree = await renderChat({ dictation, speech, stream });

      await act(async () => {
        button(tree, "Voice mode")?.props.onClick();
        await tick();
      });

      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })).toHaveLength(1);
      // On a phone the mode is the screen, so the desktop orb row is not
      // mounted behind it: one control, not two.
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })).toHaveLength(0);
      // The chat's two polite regions leave the tree with the chat behind the
      // dialog; the phone's own status line is the one announcement.
      expect(tree.root.findAllByProps({ "data-testid": "m1-turn-announcement" })).toHaveLength(0);
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-read-aloud-announcement" })
      ).toHaveLength(0);
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone-announcement" })
      ).toHaveLength(1);

      await act(async () => {
        tree.unmount();
        await tick();
      });
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.defineProperty(globalThis, "window", previous);
    }
  });

  test("on a compact screen the chat appears when the deck opens and matches the spoken reply", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: new URL("http://localhost/"),
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({
          matches: true,
          media: "",
          addEventListener: () => {},
          removeEventListener: () => {}
        })
      }
    });

    try {
      const dictation = fakeDictation();
      const speech = fakeSpeech();
      const stream = fakeStream();
      const tree = await renderChat({
        dictation,
        speech,
        stream,
        records: [storedConversation("phone-deck")]
      });
      await act(async () => {
        await tick();
      });
      expect(visibleText(tree.root)).toContain("an earlier question");

      await act(async () => {
        button(tree, "Voice mode")?.props.onClick();
        await tick();
      });

      // Centre stage covers the chat, takes it out of reach, and does not draw
      // a second transcript or a transcription-route disclosure.
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-view"]
      ).toBe("centre");
      expect(tree.root.findAllByProps({ "data-testid": "m1-chat-body" })[0]?.props.inert).toBe("");
      expect(tree.root.findAllByType("textarea")).toHaveLength(0);
      expect(visibleText(tree.root).toLowerCase()).not.toContain("transcribed");

      // Pulling the orb down returns the real conversation beside the deck.
      await act(async () => {
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone-hint" })[0]?.props.onClick();
        await tick();
      });
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-view"]
      ).toBe("deck");
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-chat-body" })[0]?.props.inert
      ).toBeUndefined();
      expect(visibleText(tree.root)).toContain("an earlier question");
      expect(visibleText(tree.root)).toContain("an earlier reply");

      // One turn: the reply painted in the chat is the exact text spoken.
      dictation.answers("Book a table for two.");
      await act(async () => {
        dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
        await tick();
        await tick();
      });
      expect(stream.calls).toHaveLength(1);
      const reply = "The Riverside has a table at seven.";
      await act(async () => {
        stream.calls[0]?.emit("The Riverside has a ");
        stream.calls[0]?.emit("table at seven.");
        await tick();
      });
      await act(async () => {
        stream.calls[0]?.done();
        await tick();
        await tick();
      });
      const log = tree.root.findAllByProps({ "data-testid": "m1-message-log" })[0];
      expect(visibleText(log!)).toContain("Book a table for two.");
      expect(visibleText(tree.root).split(reply).length - 1).toBe(1);
      expect(visibleText(tree.root)).toContain(reply);
      expect(speech.spoken.map((segments) => segments.join("")).join(" ")).toBe(reply);

      // Ending the mode restores the composer and leaves the turn in the chat.
      const end = buttonWithText(tree, "End");
      expect(end).toBeDefined();
      await act(async () => {
        end?.props.onClick();
        await tick();
      });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })).toHaveLength(0);
      expect(tree.root.findAllByType("textarea")).toHaveLength(1);
      expect(visibleText(tree.root)).toContain(reply);

      await act(async () => {
        tree.unmount();
        await tick();
      });
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.defineProperty(globalThis, "window", previous);
    }
  });

  test("a browser that does not ship the mode draws no way to reach it", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream, voiceChat: false });

    expect(button(tree, "Voice mode")).toBeUndefined();
    // Nothing is merely hidden: no bar exists and the engine was never asked to
    // open a microphone.
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })).toHaveLength(0);
    expect(dictation.calls).toEqual([]);
    tree.unmount();
  });
});

describe("a hands-free turn in an agent conversation", () => {
  /** Starts the mode and says one sentence, leaving the turn waiting. */
  async function speak(tree: ReactTestRenderer, dictation: ReturnType<typeof fakeDictation>) {
    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("What changed today?");
    await act(async () => {
      dictation.emit({ committed: "What changed today?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
  }

  function permissionPayload(
    conversationId: string,
    requestId: string,
    summary = "Run npm install in the project folder."
  ) {
    return {
      conversationId,
      requestId,
      toolName: "bash",
      summary,
      timeoutMs: 12_000,
      deviceTool: true,
      canRemember: true
    };
  }

  function permissionCards(tree: ReactTestRenderer): ReactTestInstance[] {
    return tree.root.findAll(
      (node) =>
        node.props.role === "group" &&
        visibleText(node).includes("Run npm install in the project folder.")
    );
  }

  function phoneLiveRegions(tree: ReactTestRenderer): ReactTestInstance[] {
    const phone = tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0];
    if (phone === undefined) return [];
    return phone.findAll(
      (node) =>
        node.props.role === "status" ||
        node.props.role === "alert" ||
        node.props["aria-live"] === "polite" ||
        node.props["aria-live"] === "assertive"
    );
  }

  test("a pending permission is answerable on the phone centre stage", async () => {
    const restore = compactViewport();
    try {
      const dictation = fakeDictation();
      const speech = fakeSpeech();
      const agent = fakeAgent();
      const tree = await renderChat({
        dictation,
        speech,
        stream: fakeStream(),
        agent: agent.agent,
        records: [storedConversation("agent-chat")]
      });
      await speak(tree, dictation);

      const conversationId = agent.prompts[0]?.conversationId ?? "";
      await act(async () => {
        agent.emit("agent://permission", permissionPayload(conversationId, "request-phone-1"));
        await tick();
      });

      const phoneView = () =>
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-view"];
      const phoneCopy = () => {
        const copy = tree.root.findAllByProps({ "data-testid": "m1-voice-phone-copy" })[0];
        return copy === undefined ? null : visibleText(copy);
      };

      expect(phoneView()).toBe("centre");
      expect(phoneCopy()).toBe("Permission needed");
      expect(
        visibleText(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-announcement" })[0]!)
      ).toBe("Voice mode. Permission needed.");
      expect(permissionCards(tree)).toHaveLength(1);
      expect(phoneLiveRegions(tree)).toHaveLength(1);
      expect(visibleText(phoneLiveRegions(tree)[0]!)).toBe("Voice mode. Permission needed.");
      expect(buttonWithText(tree, "Deny")).toBeDefined();
      expect(buttonWithText(tree, "Once")).toBeDefined();

      await act(async () => {
        buttonWithText(tree, "Once")?.props.onClick();
        await tick();
        await tick();
      });

      expect(agent.permissionReplies).toEqual([
        {
          conversationId,
          requestId: "request-phone-1",
          confirmed: true,
          remember: false
        }
      ]);
      expect(permissionCards(tree)).toHaveLength(0);
      expect(phoneLiveRegions(tree)).toHaveLength(1);
      expect(phoneCopy()).toBe("Thinking");
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-voice-state"]
      ).toBe("thinking");

      await act(async () => {
        tree.unmount();
        await tick();
      });
    } finally {
      restore();
    }
  });

  test("the phone deck shows one answerable permission card without ending voice mode", async () => {
    const restore = compactViewport();
    try {
      const dictation = fakeDictation();
      const speech = fakeSpeech();
      const agent = fakeAgent();
      const tree = await renderChat({
        dictation,
        speech,
        stream: fakeStream(),
        agent: agent.agent,
        records: [storedConversation("agent-chat")]
      });
      await speak(tree, dictation);

      const conversationId = agent.prompts[0]?.conversationId ?? "";
      await act(async () => {
        agent.emit("agent://permission", permissionPayload(conversationId, "request-phone-2"));
        await tick();
      });
      expect(permissionCards(tree)).toHaveLength(1);

      await act(async () => {
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone-hint" })[0]?.props.onClick();
        await tick();
      });

      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-view"]
      ).toBe("deck");
      const deckCopy = tree.root.findAllByProps({ "data-testid": "m1-voice-phone-copy" })[0];
      expect(visibleText(deckCopy!)).toBe("Permission needed");
      expect(permissionCards(tree)).toHaveLength(1);
      expect(phoneLiveRegions(tree)).toHaveLength(1);
      expect(visibleText(phoneLiveRegions(tree)[0]!)).toBe("Voice mode. Permission needed.");
      expect(buttonWithText(tree, "Once")).toBeDefined();

      await act(async () => {
        buttonWithText(tree, "Once")?.props.onClick();
        await tick();
        await tick();
      });

      expect(agent.permissionReplies).toEqual([
        {
          conversationId,
          requestId: "request-phone-2",
          confirmed: true,
          remember: false
        }
      ]);
      expect(permissionCards(tree)).toHaveLength(0);
      expect(phoneLiveRegions(tree)).toHaveLength(1);
      expect(
        visibleText(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-copy" })[0]!)
      ).toBe("Thinking");
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-view"]
      ).toBe("deck");

      await act(async () => {
        buttonWithText(tree, "End")?.props.onClick();
        await tick();
      });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })).toHaveLength(0);

      await act(async () => {
        tree.unmount();
        await tick();
      });
    } finally {
      restore();
    }
  });

  test("desktop voice mode says Permission needed beside the single composer card", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: fakeStream(),
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });
    await speak(tree, dictation);

    const conversationId = agent.prompts[0]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://permission", permissionPayload(conversationId, "request-desktop-1"));
      await tick();
    });

    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })).toHaveLength(0);
    expect(visibleText(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-copy" })[0]!)).toBe(
      "Permission needed"
    );
    expect(
      visibleText(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-announcement" })[0]!)
    ).toBe("Voice mode. Permission needed.");
    expect(permissionCards(tree)).toHaveLength(1);
    expect(buttonWithText(tree, "Deny")).toBeDefined();
    expect(buttonWithText(tree, "Once")).toBeDefined();

    await act(async () => {
      buttonWithText(tree, "Once")?.props.onClick();
      await tick();
      await tick();
    });

    expect(agent.permissionReplies).toEqual([
      {
        conversationId,
        requestId: "request-desktop-1",
        confirmed: true,
        remember: false
      }
    ]);
    expect(permissionCards(tree)).toHaveLength(0);
    expect(visibleText(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-copy" })[0]!)).toBe(
      "Thinking"
    );

    await act(async () => {
      tree.unmount();
      await tick();
    });
  });

  test("the reply is spoken from the run's deltas and ends when the run settles", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    // No chat stream at all: an agent turn answers through its own runtime.
    const noStream = (() => {
      throw new Error("an agent turn must not use the chat stream");
    }) as unknown as typeof streamM1Chat;
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: noStream },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await speak(tree, dictation);

    // The prompt went to the runtime, and the mode is waiting on the run — not
    // on the send promise, which already resolved when the prompt dispatched.
    expect(agent.prompts).toHaveLength(1);
    expect(agent.prompts[0]?.text).toBe("What changed today?");
    expect(surfaceState(tree)).toBe("thinking");

    const conversationId = agent.prompts[0]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://delta", { conversationId, text: "Two things " });
      agent.emit("agent://delta", { conversationId, text: "changed today. " });
      await tick();
    });

    // The first delta is what starts the voice, exactly as a stream would.
    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken).toEqual([["Two things changed today."]]);

    // A delta from another conversation is not this turn's and is not spoken.
    await act(async () => {
      agent.emit("agent://delta", { conversationId: "somewhere-else", text: "not this answer" });
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken).toHaveLength(1);

    // The mode is still speaking while the run is live: the send promise has
    // long resolved, so only the settle can hand the turn back.
    expect(surfaceState(tree)).toBe("speaking");

    await act(async () => {
      agent.emit("agent://settled", {
        conversationId,
        sessionId: "ses_voice",
        aborted: false
      });
      await tick();
      speech.finish();
      await tick();
      await tick();
    });

    expect(surfaceState(tree)).toBe("listening");
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    tree.unmount();
  });

  test("a delta from before this turn's prompt never reaches the speaker", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    // A late event from the run before this one, before the prompt exists.
    await act(async () => {
      agent.emit("agent://delta", { conversationId: "agent-chat", text: "the previous answer" });
      agent.emit("agent://settled", {
        conversationId: "agent-chat",
        sessionId: "ses_voice",
        aborted: false
      });
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");
    expect(speech.spoken).toEqual([]);

    dictation.answers("What changed today?");
    await act(async () => {
      dictation.emit({ committed: "What changed today?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("thinking");
    // The stale settle did not end the turn that has now started.
    expect(agent.prompts).toHaveLength(1);

    await act(async () => {
      await act(async () => {});
    });
    tree.unmount();
  });

  test("a second spoken turn while the run is live is refused, not queued", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await speak(tree, dictation);
    const conversationId = agent.prompts[0]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://delta", { conversationId, text: "Two things changed. " });
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");

    // Barge in, then speak again while the run is still live. The runtime has
    // no queue drain, so this turn must be refused rather than parked in it.
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    dictation.answers("And what else?");
    await act(async () => {
      dictation.emit({ committed: "And what else?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(agent.prompts).toHaveLength(1);
    expect(surfaceState(tree)).toBe("off");
    expect(visibleText(tree.root)).toContain(VOICE_TURN_PENDING);
    tree.unmount();
  });

  test("with voice mode off the same run speaks nothing", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    // A composer send, with the mode never started.
    await typeInto(tree, "What changed today?");
    const form = tree.root.findByType("form");
    await act(async () => {
      form.props.onSubmit({ preventDefault() {} });
      await tick();
      await tick();
    });

    expect(agent.prompts).toHaveLength(1);
    const conversationId = agent.prompts[0]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://delta", { conversationId, text: "Two things changed." });
      agent.emit("agent://settled", {
        conversationId,
        sessionId: "ses_voice",
        aborted: false
      });
      await tick();
    });

    expect(speech.spoken).toEqual([]);
    expect(speech.stops).toEqual([]);
    tree.unmount();
  });

  /** Drives an agent voice reply until its second sentence is playing and the run settled. */
  async function settleAgentTwoSentenceReply(
    tree: ReactTestRenderer,
    dictation: ReturnType<typeof fakeDictation>,
    speech: ReturnType<typeof fakeSpeech>,
    agent: ReturnType<typeof fakeAgent>
  ): Promise<string> {
    await speak(tree, dictation);
    const conversationId = agent.prompts[0]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://delta", { conversationId, text: "First sentence. " });
      await tick();
      agent.emit("agent://delta", { conversationId, text: "Second sentence. " });
      await tick();
    });
    expect(speech.spoken).toEqual([["First sentence."]]);
    await act(async () => {
      speech.finish();
      await tick();
      await tick();
    });
    expect(speech.spoken).toEqual([["First sentence."], ["Second sentence."]]);
    await act(async () => {
      agent.emit("agent://settled", {
        conversationId,
        sessionId: "ses_voice",
        aborted: false
      });
      await tick();
      await tick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    // The live run gives way to storage after a 2s fallback in this double
    // (no stored agent row is written), which is what releases the next send.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2050));
      await tick();
    });
    return conversationId;
  }

  test("continue after a cut in agent mode speaks the remainder with no new agent prompt", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await settleAgentTwoSentenceReply(tree, dictation, speech, agent);
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    dictation.answers("continue");
    await act(async () => {
      dictation.emit({ committed: "continue", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(agent.prompts).toHaveLength(1);
    expect(speech.spoken).toEqual([
      ["First sentence."],
      ["Second sentence."],
      ["Second sentence."]
    ]);
    expect(visibleText(tree.root)).not.toContain("cut off before it finished playing");
    tree.unmount();
  });

  test("a spoken follow-up after an agent cut carries the cut note once and not into the next turn", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await settleAgentTwoSentenceReply(tree, dictation, speech, agent);
    dictation.answers("What about tomorrow?");
    await act(async () => {
      dictation.emit({ committed: "What about tomorrow?", tentative: "", phase: "final" });
      await tick();
      await tick();
      await tick();
    });

    expect(agent.prompts).toHaveLength(2);
    const prompt = agent.prompts[1]?.text ?? "";
    expect(prompt).toContain("cut off before it finished playing");
    expect(prompt).toContain("First sentence.");
    expect(prompt).toContain("Second sentence.");
    expect(prompt).toContain("What about tomorrow?");
    expect(prompt.indexOf("What about tomorrow?")).toBeGreaterThan(
      prompt.indexOf("Second sentence.")
    );
    const visible = visibleText(tree.root);
    expect(visible).not.toContain("cut off before it finished playing");
    expect(visible).not.toContain("only heard it up to");
    expect(visible.split("What about tomorrow?").length - 1).toBe(1);

    // Complete this agent run, then ask a fresh turn: the note did not stick.
    const conversationId = agent.prompts[1]?.conversationId ?? "";
    await act(async () => {
      agent.emit("agent://delta", { conversationId, text: "Answer two. " });
      await tick();
      agent.emit("agent://settled", {
        conversationId,
        sessionId: "ses_voice",
        aborted: false
      });
      await tick();
      await tick();
      speech.finishLatest();
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 2050));
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    dictation.answers("Another question.");
    await act(async () => {
      dictation.emit({ committed: "Another question.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    expect(agent.prompts).toHaveLength(3);
    expect(agent.prompts[2]?.text).toBe("Another question.");
    tree.unmount();
  });

  test("a typed follow-up after an agent cut carries the cut note outside the stored message", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const agent = fakeAgent();
    const tree = await renderChat({
      dictation,
      speech,
      stream: { calls: [], streamChat: fakeStream().streamChat },
      agent: agent.agent,
      records: [storedConversation("agent-chat")]
    });

    await settleAgentTwoSentenceReply(tree, dictation, speech, agent);
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    await typeInto(tree, "Typed follow-up");
    const form = tree.root.findByType("form");
    await act(async () => {
      form.props.onSubmit({ preventDefault() {} });
      await tick();
      await tick();
    });

    expect(agent.prompts).toHaveLength(2);
    const prompt = agent.prompts[1]?.text ?? "";
    expect(prompt).toContain("cut off before it finished playing");
    expect(prompt).toContain("First sentence.");
    expect(prompt).toContain("Second sentence.");
    expect(prompt.endsWith("Typed follow-up")).toBe(true);
    const visible = visibleText(tree.root);
    expect(visible).not.toContain("cut off before it finished playing");
    expect(visible.split("Typed follow-up").length - 1).toBe(1);
    tree.unmount();
  });
});

describe("a spoken turn keeps what the reader is typing", () => {
  test("the draft survives a reply the reader never typed", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    // A conversation already exists, so the voice turn creates nothing and the
    // draft's key does not change underneath it.
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("draft-chat")]
    });

    await typeInto(tree, "half a draft");
    expect(draftValue(tree)).toBe("half a draft");

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Read this aloud.");
    await act(async () => {
      dictation.emit({ committed: "Read this aloud.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      stream.calls[0]?.emit("The reply is spoken. ");
      stream.calls[0]?.done();
      await tick();
      speech.finish();
      await tick();
      await tick();
    });

    // The spoken turn sent the transcript, not the draft: the draft is still
    // the reader's, so it is still there.
    expect(stream.calls.map((call) => call.text)).toEqual(["Read this aloud."]);
    expect(draftValue(tree)).toBe("half a draft");

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    tree.unmount();
  });
});

describe("a second spoken turn", () => {
  test("queued behind a live reply, it is still spoken", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("First question.");
    await act(async () => {
      dictation.emit({ committed: "First question.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      stream.calls[0]?.emit("The first answer begins. ");
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken).toHaveLength(1);

    // Barge in while the first prompt's send promise is still pending.
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    dictation.answers("Second question.");
    await act(async () => {
      dictation.emit({ committed: "Second question.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // The first turn is still in flight, so this one waits in the queue. It is
    // not dropped, and the mode keeps the turn open for it.
    expect(stream.calls).toHaveLength(1);
    expect(surfaceState(tree)).toBe("thinking");

    // The first reply ends, the queue drains, and the second reply is spoken.
    await act(async () => {
      stream.calls[0]?.done();
      await tick();
    });
    await waitFor(() => stream.calls.length === 2);
    expect(stream.calls).toHaveLength(2);
    expect(stream.calls[1]?.text).toBe("Second question.");

    await act(async () => {
      stream.calls[1]?.emit("The second answer. ");
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken.at(-1)).toEqual(["The second answer."]);

    await act(async () => {
      stream.calls[1]?.done();
      await tick();
    });
    await finishSpeechUntil(speech, tree, "listening", true);
    expect(surfaceState(tree)).toBe("listening");

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    tree.unmount();
  });
});

describe("a spoken turn nothing was attempted for", () => {
  test("a prompt still waiting for its reply says so, not that the turn failed", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("pending-chat", { unanswered: true })]
    });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Are you there?");
    await act(async () => {
      dictation.emit({ committed: "Are you there?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // Nothing was sent, so the mode ends with the refusal's own sentence.
    expect(stream.calls).toEqual([]);
    expect(surfaceState(tree)).toBe("off");
    expect(visibleText(tree.root)).toContain(VOICE_TURN_PENDING);
    expect(visibleText(tree.root)).not.toContain("couldn't finish that turn");
    tree.unmount();
  });
});

describe("a recording that held no speech", () => {
  /** Starts the mode, says nothing, and ends the recording. */
  async function silentTurn(
    tree: ReactTestRenderer,
    dictation: ReturnType<typeof fakeDictation>,
    marker: string
  ): Promise<void> {
    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers(marker);
    await act(async () => {
      dictation.emit({ committed: marker, tentative: "", phase: "final" });
      await tick();
      await tick();
    });
  }

  test("a marker is not sent and does not become the turn", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await silentTurn(tree, dictation, "[BLANK_AUDIO]");

    // Silence is not a message: nothing reached the model, the draft stayed the
    // reader's, and the mode went back to listening.
    expect(stream.calls).toEqual([]);
    expect(draftValue(tree)).toBe("");
    expect(surfaceState(tree)).toBe("listening");
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);
    tree.unmount();
  });

  test("the composer's own microphone drops it too", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await typeInto(tree, "half a draft");
    await act(async () => {
      button(tree, "Dictate")?.props.onClick();
      await tick();
    });
    dictation.answers("[ Silence ]");
    await act(async () => {
      dictation.emit({ committed: "[ Silence ]", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // The draft is exactly what the reader typed: a decode of silence cannot
    // append anything to it, and cannot send anything from it.
    expect(draftValue(tree)).toBe("half a draft");
    expect(stream.calls).toEqual([]);
    tree.unmount();
  });

  test("real speech that contains brackets survives both paths", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await silentTurn(tree, dictation, "I said [quietly] that I would be late.");

    expect(stream.calls.map((call) => call.text)).toEqual([
      "I said [quietly] that I would be late."
    ]);
    tree.unmount();
  });
});

describe("the composer and the loop share one dictation engine", () => {
  test("the final transcript is sent, and none of it is typed into the draft", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });

    // The words arrive while the mode owns the session. The composer is a
    // listener of the same engine, and it must hear none of this: a spoken turn
    // is the message, not a draft behind the surface.
    dictation.emit({ committed: "Book a table", tentative: "", phase: "listening" });
    expect(draftValue(tree)).toBe("");
    expect(dictation.engine.claimedBy()).toBe("voice");

    dictation.answers("Book a table for two at seven.");
    await act(async () => {
      dictation.emit({
        committed: "Book a table for two at seven.",
        tentative: "",
        phase: "final"
      });
      await tick();
      await tick();
    });

    // The loop took the transcript and sent it. The composer took nothing, so
    // the draft — and the turn after the mode — are the reader's.
    expect(stream.calls.map((call) => call.text)).toEqual(["Book a table for two at seven."]);
    expect(draftValue(tree)).toBe("");

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(dictation.engine.claimedBy()).toBe("composer");
    tree.unmount();
  });

  test("after the mode ends, the composer's microphone types again", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });

    // The session was handed back, so the composer's own dictation is not
    // muted by a claim the mode forgot to release.
    await act(async () => {
      button(tree, "Dictate")?.props.onClick();
      await tick();
    });
    dictation.answers("typed by dictation");
    await act(async () => {
      dictation.emit({ committed: "typed by dictation", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(draftValue(tree)).toBe("typed by dictation");
    expect(stream.calls).toEqual([]);
    tree.unmount();
  });

  test("a mode started while the draft is dictating sends its own words only", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    // A conversation already exists, so the voice turn creates nothing and the
    // draft's key does not change underneath it.
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("dictation-chat")]
    });

    // The reader is dictating into the draft when the mode starts: the composer
    // owns a session the mode must not adopt.
    await act(async () => {
      button(tree, "Dictate")?.props.onClick();
      await tick();
    });
    await act(async () => {
      dictation.emit({ committed: "book a table", tentative: "", phase: "listening" });
      await tick();
    });
    expect(draftValue(tree)).toBe("book a table");
    expect(dictation.engine.claimedBy()).toBe("composer");

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
      await tick();
    });

    // The mode opened its own microphone; the composer's session is closed.
    expect(surfaceState(tree)).toBe("listening");
    expect(dictation.engine.claimedBy()).toBe("voice");
    expect(dictation.calls.filter((call) => call === "cancelStream")).toHaveLength(1);

    dictation.answers("book a table for two");
    await act(async () => {
      dictation.emit({ committed: "book a table for two.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // The turn is the mode's session, and the draft keeps the words it typed.
    expect(stream.calls.map((call) => call.text)).toEqual(["book a table for two."]);
    expect(draftValue(tree)).toBe("book a table");

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    tree.unmount();
  });
});

describe("the mode floats above the composer", () => {
  test("the conversation and the composer stay on screen and reachable", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("screen-chat")]
    });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });

    const surface = tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })[0];
    expect(surface).toBeDefined();
    // The orb is the mode's only control.
    expect(surface!.findAllByType("button")).toHaveLength(1);
    expect(button(tree, "End voice mode")).toBeDefined();

    // The chat is not covered, hidden, or marked inert: its log, its field and
    // its controls are the screen the mode runs on.
    const body = tree.root.findAllByProps({ "data-testid": "m1-chat-body" })[0];
    expect(body?.props.inert).toBeUndefined();
    expect(body?.props["aria-hidden"]).toBeUndefined();
    expect(tree.root.findByType("textarea")).toBeDefined();
    expect(button(tree, "Send message")).toBeDefined();
    expect(button(tree, "Attach document or photo")).toBeDefined();

    // And the stored conversation is still readable under the orb.
    expect(tree.root.findAllByProps({ "data-testid": "m1-message-log" })).toHaveLength(1);

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBeNull();
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })).toHaveLength(0);
    tree.unmount();
  });

  test("the spoken turn is a normal message in the transcript", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    await act(async () => {
      stream.calls[0]?.emit("Riverside has a table at seven. ");
      stream.calls[0]?.done();
      await tick();
      await tick();
    });

    // The words the reader spoke and the reply they heard are in the log, not
    // on the orb: nothing the mode said is hidden from the person reading.
    const log = tree.root.findAllByProps({ "data-testid": "m1-message-log" })[0];
    expect(visibleText(log!)).toContain("Book a table for two.");
    expect(visibleText(log!)).toContain("Riverside has a table at seven.");
    tree.unmount();
  });

  test("the surface never renders the conversation", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("hidden-chat")]
    });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });

    const surface = tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })[0];
    expect(surface!.findAll((node) => node.props.role === "log")).toHaveLength(0);
    // The stored prompt is in the conversation, not on this screen.
    expect(visibleText(surface!)).not.toContain("an earlier question");
    expect(visibleText(surface!)).toBe("Voice mode. Listening. Listening");
    tree.unmount();
  });

  test("the orb is the app's one live region, and the composer's stays quiet", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });

    // Exactly one region announces the voice session, and it is the orb's: a
    // second region saying "Listening" fails here.
    const statusRegions = (): ReactTestInstance[] =>
      tree.root.findAll((node) => node.props.role === "status");
    const listeningRegions = statusRegions().filter((node) =>
      visibleText(node).includes("Listening")
    );
    expect(listeningRegions).toHaveLength(1);
    expect(visibleText(listeningRegions[0]!)).toBe("Voice mode. Listening.");

    // The turn's words go to the model, never to a draft, so the composer has
    // nothing truthful to add — and it must not claim it added words.
    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    const composerRegion = (): string =>
      visibleText(tree.root.findAllByProps({ "data-testid": "m1-dictation-status" })[0]!);
    const addedRegions = statusRegions().filter((node) =>
      visibleText(node).includes("Added your words")
    );
    expect(addedRegions).toHaveLength(0);
    expect(composerRegion()).toBe("");

    // Ending the mode hands the microphone back without replaying the voice
    // turn's last sentence in the composer's voice.
    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBeNull();
    expect(composerRegion()).toBe("");
    tree.unmount();
  });

  test("the circle stops the reply, and then ends the mode", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Read me the news.");
    await act(async () => {
      dictation.emit({ committed: "Read me the news.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      stream.calls[0]?.emit("The first headline. ");
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    expect(speech.spoken).toHaveLength(1);

    // While a reply is spoken the same circle is the barge-in.
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");
    expect(speech.stops.length).toBeGreaterThan(0);

    await act(async () => {
      button(tree, "End voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBeNull();
    // Every exit closes the microphone and silences the speaker.
    expect(dictation.engine.snapshot().phase).toBe("idle");
    expect(speech.stops.length).toBeGreaterThan(1);
    tree.unmount();
  });

  test("typing takes the conversation back and keeps the words", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    await typeInto(tree, "hold on");

    // The field is the reader's the moment they touch it: the mode ends, the
    // microphone closes, and the draft is exactly what they typed.
    expect(surfaceState(tree)).toBeNull();
    expect(draftValue(tree)).toBe("hold on");
    expect(button(tree, "Voice mode")?.props["aria-pressed"]).toBe(false);
    expect(dictation.engine.snapshot().phase).toBe("idle");
    tree.unmount();
  });

  test("the mic control mutes the mode without ending it, and back", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    expect(dictation.engine.snapshot().phase).toBe("recording");

    await act(async () => {
      button(tree, "Mute microphone")?.props.onClick();
      await tick();
    });

    // The mode is still on and the orb still there, but the microphone is not:
    // the surface says muted rather than claiming to listen.
    expect(surfaceState(tree)).toBe("listening");
    const surface = tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })[0];
    expect(surface?.props["data-muted"]).toBe("");
    expect(button(tree, "Voice mode")?.props["aria-pressed"]).toBe(true);
    expect(dictation.engine.snapshot().phase).toBe("idle");

    await act(async () => {
      button(tree, "Unmute microphone")?.props.onClick();
      await tick();
    });
    expect(dictation.engine.snapshot().phase).toBe("recording");
    expect(
      tree.root.findAllByProps({ "data-testid": "m1-voice-mode" })[0]?.props["data-muted"]
    ).toBeUndefined();
    tree.unmount();
  });

  test("the entry control ends the mode and leaves the field empty", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });

    // One press on, the same press off: the close control is where the mode was
    // entered, so the orb is never a second exit beside it.
    expect(surfaceState(tree)).toBeNull();
    expect(button(tree, "Stop generating")).toBeUndefined();
    expect(dictation.engine.snapshot().phase).toBe("idle");
    tree.unmount();
  });
});

describe("a reply cut before it finished playing", () => {
  /** Starts the mode and gets a two-sentence batch reply playing its second half. */
  async function cutReadyReply() {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({ dictation, speech, stream });
    await act(async () => {
      button(tree, "Voice mode")?.props.onClick();
      await tick();
    });
    dictation.answers("Tell me the plan.");
    await act(async () => {
      dictation.emit({ committed: "Tell me the plan.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    await act(async () => {
      stream.calls[0]?.emit("First sentence. ");
      await tick();
      stream.calls[0]?.emit("Second sentence. ");
      await tick();
      await tick();
    });
    expect(speech.spoken).toEqual([["First sentence."]]);
    // First batch heard; the reply moves on to the second batch.
    await act(async () => {
      speech.finish();
      await tick();
      await tick();
    });
    expect(speech.spoken).toEqual([["First sentence."], ["Second sentence."]]);
    // The model finishes; the second batch is still playing. Wait for the
    // last word's reveal before the live reply commits.
    await act(async () => {
      stream.calls[0]?.done();
      await new Promise((resolve) => setTimeout(resolve, 220));
      await tick();
      await tick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("speaking");
    return { tree, dictation, speech, stream };
  }

  test("continue after a cut speaks the exact remainder with no model send or duplicate bubbles", async () => {
    const { tree, dictation, speech, stream } = await cutReadyReply();

    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");
    const sentBefore = stream.calls.length;

    dictation.answers("continue");
    await act(async () => {
      dictation.emit({ committed: "continue", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(stream.calls).toHaveLength(sentBefore);
    expect(speech.spoken).toEqual([
      ["First sentence."],
      ["Second sentence."],
      ["Second sentence."]
    ]);
    const visible = visibleText(tree.root);
    expect(visible).toContain("First sentence. Second sentence.");
    expect(visible.split("First sentence. Second sentence.").length - 1).toBe(1);

    await act(async () => {
      speech.finishLatest();
      await tick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");
    tree.unmount();
  });

  test("a typed continue after a cut is an ordinary model turn with the cut note", async () => {
    const { tree, speech, stream } = await cutReadyReply();
    await act(async () => {
      button(tree, "Stop the reply")?.props.onClick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");
    const spokenBefore = speech.spoken.length;

    await typeInto(tree, "continue");
    const form = tree.root.findByType("form");
    await act(async () => {
      form.props.onSubmit({ preventDefault() {} });
      await tick();
      await tick();
    });

    expect(stream.calls).toHaveLength(2);
    expect(stream.calls[1]?.text).toBe("continue");
    const context = stream.calls[1]?.context ?? [];
    const note = context.find(
      (entry) =>
        entry.role === "system" &&
        typeof entry.content === "string" &&
        entry.content.includes("cut off before it finished playing")
    );
    expect(note?.content).toContain("First sentence.");
    expect(note?.content).toContain("Second sentence.");
    expect(speech.spoken).toHaveLength(spokenBefore);
    expect(visibleText(tree.root)).not.toContain("cut off before it finished playing");
    tree.unmount();
  });

  test("a different follow-up is told what was heard, once, and the note stays out of the transcript", async () => {
    const { tree, dictation, speech, stream } = await cutReadyReply();

    dictation.answers("What about the budget?");
    await act(async () => {
      dictation.emit({ committed: "What about the budget?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(stream.calls).toHaveLength(2);
    const context = stream.calls[1]?.context ?? [];
    const note = context.find(
      (entry) =>
        entry.role === "system" &&
        typeof entry.content === "string" &&
        entry.content.includes("cut off before it finished playing")
    );
    expect(note).toBeDefined();
    expect(note?.content).toContain("First sentence.");
    expect(note?.content).toContain("Second sentence.");
    expect(stream.calls[1]?.text).toBe("What about the budget?");
    expect(visibleText(tree.root)).not.toContain("cut off before it finished playing");
    expect(visibleText(tree.root)).not.toContain("only heard it up to");

    // Finish this reply and ask one more follow-up: no stale cut note.
    await act(async () => {
      stream.calls[1]?.emit("Answer two. ");
      await tick();
      stream.calls[1]?.done();
      await tick();
      await tick();
      speech.finishLatest();
      await tick();
      await tick();
    });
    expect(surfaceState(tree)).toBe("listening");

    dictation.answers("And then?");
    await act(async () => {
      dictation.emit({ committed: "And then?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    expect(stream.calls).toHaveLength(3);
    const nextContext = stream.calls[2]?.context ?? [];
    expect(
      nextContext.some(
        (entry) =>
          entry.role === "system" &&
          typeof entry.content === "string" &&
          entry.content.includes("cut off")
      )
    ).toBe(false);
    tree.unmount();
  });
});

describe("the voice highlight through the chat", () => {
  test("follows the live reply into the stored newest turn and clears when speech ends", async () => {
    const dictation = fakeDictation();
    const speech = fakeSpeech();
    const stream = fakeStream();
    const tree = await renderChat({
      dictation,
      speech,
      stream,
      records: [storedConversation("voice-highlight")]
    });
    await act(async () => {
      await tick();
    });

    try {
      await act(async () => {
        button(tree, "Voice mode")?.props.onClick();
        await tick();
      });
      dictation.answers("Tell me the plan.");
      await act(async () => {
        dictation.emit({ committed: "Tell me the plan.", tentative: "", phase: "final" });
        await tick();
        await tick();
      });
      await act(async () => {
        stream.calls[0]?.emit("First sentence. ");
        stream.calls[0]?.emit("Second sentence.");
        await tick();
        await new Promise((resolve) => setTimeout(resolve, 120));
        await tick();
      });

      expect(spokenHighlight.snapshot()).toEqual({ targetId: "voice", word: 0 });
      const live = tree.root.findAllByProps({ "data-testid": "m1-streaming-turn" })[0];
      expect(live).toBeDefined();
      const liveWords = live!.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      );
      expect(liveWords.length).toBeGreaterThan(0);

      await act(async () => {
        stream.calls[0]?.done();
        await tick();
        // The final sentence drains through the pacer before the turn commits.
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tick();
      });
      expect(surfaceState(tree)).toBe("speaking");
      expect(tree.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
      expect(spokenHighlight.snapshot().targetId).toBe("voice");

      const log = tree.root.findAllByProps({ "data-testid": "m1-message-log" })[0];
      const storedWords = log!.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      );
      expect(storedWords.length).toBeGreaterThan(0);
      const wrapped = storedWords.map((node) => visibleText(node)).join(" ");
      expect(wrapped).toContain("First");
      expect(wrapped).toContain("Second");
      expect(wrapped).not.toContain("earlier");

      await act(async () => {
        speech.finish();
        await tick();
        speech.finish();
        await tick();
        await tick();
      });
      expect(surfaceState(tree)).toBe("listening");
      expect(spokenHighlight.snapshot().targetId).toBeNull();
      expect(
        tree.root
          .findAllByProps({ "data-testid": "m1-message-log" })[0]!
          .findAll(
            (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
          )
      ).toHaveLength(0);
    } finally {
      await act(async () => {
        tree.unmount();
        await tick();
      });
      spokenHighlight.end("voice");
    }
  });

  test("the phone centre shows the speaking reply with its highlighted words", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: new URL("http://localhost/"),
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({
          matches: true,
          media: "",
          addEventListener: () => {},
          removeEventListener: () => {}
        })
      }
    });

    try {
      const dictation = fakeDictation();
      const speech = fakeSpeech();
      const stream = fakeStream();
      const tree = await renderChat({ dictation, speech, stream });
      await act(async () => {
        await tick();
      });
      await act(async () => {
        button(tree, "Voice mode")?.props.onClick();
        await tick();
      });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })).toHaveLength(0);

      dictation.answers("Read me the answer.");
      await act(async () => {
        dictation.emit({ committed: "Read me the answer.", tentative: "", phase: "final" });
        await tick();
        await tick();
      });
      await act(async () => {
        stream.calls[0]?.emit("The table is booked ");
        stream.calls[0]?.emit("for seven. ");
        await tick();
        await tick();
      });

      const region = tree.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })[0];
      expect(region).toBeDefined();
      expect(region?.props["aria-label"]).toBe("Reply being read aloud");
      expect(visibleText(region!)).toContain("The table is booked for seven.");
      const words = region!.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      );
      expect(words.length).toBe(6);

      await act(async () => {
        stream.calls[0]?.done();
        await tick();
        speech.finish();
        await tick();
        speech.finish();
        await tick();
        await tick();
      });
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone" })[0]?.props["data-voice-state"]
      ).toBe("listening");
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })).toHaveLength(0);

      await act(async () => {
        tree.unmount();
        await tick();
      });
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.defineProperty(globalThis, "window", previous);
      spokenHighlight.end("voice");
    }
  });
});
