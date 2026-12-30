import { expect, test } from "bun:test";
import { createControlEventHub } from "./eventBridge";
import type { ControlEventMessage } from "./types";

const CHANNELS = [
  "agent://delta",
  "agent://thinking",
  "agent://message",
  "agent://tool",
  "agent://permission",
  "agent://settled",
  "agent://error"
];

test("waitForLiveListeners resolves immediately without a declared live consumer", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  let resolved = false;
  void hub.waitForLiveListeners().then(() => {
    resolved = true;
  });
  await Promise.resolve();
  expect(resolved).toBe(true);
  hub.dispose();
});

test("waitForLiveListeners resolves only after all seven live channels attach", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  let resolved = false;
  const ready = hub.waitForLiveListeners().then(() => {
    resolved = true;
  });
  const detach: Array<() => void> = [];
  for (let index = 0; index < CHANNELS.length - 1; index += 1) {
    detach.push(await hub.source.listen(CHANNELS[index]!, () => {}));
  }
  await Promise.resolve();
  await Promise.resolve();
  expect(resolved).toBe(false);
  detach.push(await hub.source.listen(CHANNELS[CHANNELS.length - 1]!, () => {}));
  await ready;
  expect(resolved).toBe(true);
  for (const off of detach) off();
  hub.dispose();
});

test("readiness is per attachment generation and resets on detach", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const firstDetach: Array<() => void> = [];
  for (const channel of CHANNELS) {
    firstDetach.push(await hub.source.listen(channel, () => {}));
  }
  await hub.waitForLiveListeners();

  // Detaching a complete generation invalidates readiness for the next replay.
  for (const off of firstDetach) off();
  let resolvedAfterDetach = false;
  void hub.waitForLiveListeners().then(() => {
    resolvedAfterDetach = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(resolvedAfterDetach).toBe(false);

  hub.expectLiveListeners();
  const secondDetach: Array<() => void> = [];
  for (const channel of CHANNELS) {
    secondDetach.push(await hub.source.listen(channel, () => {}));
  }
  await hub.waitForLiveListeners();
  for (const off of secondDetach) off();
  hub.dispose();
});

test("new attachment generation ignores listeners from the previous generation", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const detach: Array<() => void> = [];
  for (const channel of CHANNELS) {
    detach.push(await hub.source.listen(channel, () => {}));
  }
  await hub.waitForLiveListeners();

  hub.expectLiveListeners();
  let resolved = false;
  const ready = hub.waitForLiveListeners().then(() => {
    resolved = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(resolved).toBe(false);
  for (const channel of CHANNELS) {
    detach.push(await hub.source.listen(channel, () => {}));
  }
  await ready;
  expect(resolved).toBe(true);
  for (const off of detach) off();
  hub.dispose();
});

test("partial attach failure fail-open survives post-error detaches without re-arming a hung wait", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const offDelta = await hub.source.listen(CHANNELS[0]!, () => {});
  const offThinking = await hub.source.listen(CHANNELS[1]!, () => {});

  // Wrapped listen catches an attach error and fails open; the live hook's
  // catch handler then detaches already-attached channels.
  hub.failOpenLiveListeners();
  offThinking();
  offDelta();

  const resolved = await Promise.race([
    hub.waitForLiveListeners().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
  ]);
  expect(resolved).toBe(true);

  // A fresh expectation/attach cycle still works after the failed generation.
  hub.expectLiveListeners();
  const detach: Array<() => void> = [];
  for (const channel of CHANNELS) {
    detach.push(await hub.source.listen(channel, () => {}));
  }
  const reattached = await Promise.race([
    hub.waitForLiveListeners().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
  ]);
  expect(reattached).toBe(true);
  for (const off of detach) off();
  hub.dispose();
});

test("detach fail-open marks the generation so later detaches do not re-arm a pending wait", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const offDelta = await hub.source.listen(CHANNELS[0]!, () => {});
  const offMessage = await hub.source.listen(CHANNELS[2]!, () => {});
  offMessage();
  offDelta();
  const resolved = await Promise.race([
    hub.waitForLiveListeners().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
  ]);
  expect(resolved).toBe(true);
  hub.dispose();
});

test("partial attach detach and explicit fail-open resolve readiness without hanging", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const off = await hub.source.listen(CHANNELS[0]!, () => {});
  off();
  await hub.waitForLiveListeners();

  hub.expectLiveListeners();
  let resolved = false;
  void hub.waitForLiveListeners().then(() => {
    resolved = true;
  });
  await Promise.resolve();
  expect(resolved).toBe(false);
  hub.failOpenLiveListeners();
  await Promise.resolve();
  await Promise.resolve();
  expect(resolved).toBe(true);
  hub.dispose();
});

test("events replayed after the listener handshake reach every attached channel", async () => {
  const hub = createControlEventHub({ subscribeEvents: () => () => {} }, { autoSubscribe: false });
  hub.expectLiveListeners();
  const received: string[] = [];
  for (const channel of CHANNELS) {
    await hub.source.listen(channel, (payload) => {
      const record = payload as { text?: string };
      if (record.text !== undefined) received.push(record.text);
    });
  }
  await hub.waitForLiveListeners();
  const message: ControlEventMessage = {
    deviceId: "host",
    v: 1,
    seq: 0,
    kind: "session.event",
    conversationId: "conv",
    event: { kind: "delta", text: "Replayed" }
  };
  hub.ingest(message);
  expect(received).toEqual(["Replayed"]);
  hub.dispose();
});
