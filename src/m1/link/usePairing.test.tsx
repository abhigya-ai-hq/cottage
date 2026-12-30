import { afterEach, expect, jest, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { x25519 } from "@noble/curves/ed25519";
import {
  LinkClientError,
  type JoinLinkSessionInput,
  type LinkClient,
  type LinkLookupResult,
  type LinkSession,
  type LinkStatusResult
} from "./client";
import { cameraErrorMessage } from "./camera";
import type { PairRole } from "./pairing";
import {
  PAIR_CONFIRM_FAILED,
  PAIR_LEGACY_UPDATE,
  PAIR_QR_CHANGED,
  usePairing,
  type UsePairingResult
} from "./usePairing";
import {
  decodeLinkQrV2,
  deriveLinkKeyV2,
  encodeLinkQr,
  linkJoinProof,
  linkMatchPhraseV3,
  linkPresenterConfirm,
  verifyLinkJoinProof
} from "./protocol";

const NOW = 1_800_000_000_000;
const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const SCANNER_SECRET = new Uint8Array(32).fill(31);
const SCANNER_PUB = x25519.getPublicKey(SCANNER_SECRET);
const ACCOUNT = new Uint8Array(32).fill(21);
const REAL_PUB = x25519.getPublicKey(new Uint8Array(32).fill(41));
const FAKE_SECRET = new Uint8Array(32).fill(42);
const FAKE_PUB = x25519.getPublicKey(FAKE_SECRET);

type Row = { -readonly [K in keyof LinkStatusResult]: LinkStatusResult[K] };

function matching(api: UsePairingResult, token: Uint8Array, at?: number): Uint8Array | null {
  return api.matchJoinProof(linkJoinProof(token, SESSION_ID, SCANNER_PUB), SCANNER_PUB, at);
}

function makeRelay(clock: { now: number }) {
  const row: Row = {
    sessionId: SESSION_ID,
    status: "open",
    initiatorPub: REAL_PUB,
    joinerPub: null,
    nonce: null,
    ciphertext: null,
    pairVersion: 2,
    scannerMode: null,
    joinProof: null,
    keyConfirm: null,
    presenterConfirm: null,
    expiresAt: clock.now + 120_000
  };
  const relay = {
    clock,
    row,
    creates: 0,
    createVersion: 2,
    code: "",
    pub: null as Uint8Array | null,
    joins: [] as JoinLinkSessionInput[],
    confirms: [] as Uint8Array[],
    lookupPub: null as Uint8Array | null,
    lookupVersion: 2,
    joinMode: undefined as Row["scannerMode"] | undefined,
    sends: [] as { nonce: Uint8Array; ciphertext: Uint8Array }[],
    hostSent: 0,
    hostSentError: null as Error | null,
    holdLinked: false,
    linkedError: null as Error | null,
    linkedGate: null as (() => void) | null,
    linked: [] as Uint8Array[],
    waiters: [] as { until: (status: LinkStatusResult) => boolean; resolve: () => void }[],
    waits: 0,
    holdConfirm: false,
    confirmValue: null as Uint8Array | null,
    gate: null as (() => void) | null,
    async createSession(input: { initiatorPub: Uint8Array; code: string }): Promise<LinkSession> {
      relay.creates += 1;
      relay.code = input.code;
      relay.pub = Uint8Array.from(input.initiatorPub);
      row.initiatorPub = Uint8Array.from(input.initiatorPub);
      row.expiresAt = clock.now + 120_000;
      return { sessionId: SESSION_ID, expiresAt: row.expiresAt, pairVersion: relay.createVersion };
    },
    async lookup(code: string): Promise<LinkLookupResult> {
      if (code.length !== 6) throw new LinkClientError("not-found");
      return {
        sessionId: SESSION_ID,
        initiatorPub: relay.lookupPub ?? row.initiatorPub,
        expiresAt: row.expiresAt,
        pairVersion: relay.lookupVersion
      };
    },
    async join(_s: string, joinerPub: Uint8Array, input?: JoinLinkSessionInput): Promise<void> {
      relay.joins.push(input as JoinLinkSessionInput);
      row.joinerPub = Uint8Array.from(joinerPub);
      row.scannerMode = relay.joinMode === undefined ? (input?.mode ?? null) : relay.joinMode;
      row.joinProof = input !== undefined && "proof" in input ? input.proof : null;
      row.keyConfirm = input?.keyConfirm ?? null;
      row.status = "joined";
    },
    async confirmPresenter(_s: string, value: Uint8Array): Promise<void> {
      relay.confirms.push(Uint8Array.from(value));
      if (relay.holdConfirm) await new Promise<void>((resolve) => (relay.gate = resolve));
      row.presenterConfirm = Uint8Array.from(relay.confirmValue ?? value);
    },
    async sendSecret(_s: string, nonce: Uint8Array, ciphertext: Uint8Array): Promise<void> {
      relay.sends.push({ nonce: Uint8Array.from(nonce), ciphertext: Uint8Array.from(ciphertext) });
      row.nonce = Uint8Array.from(nonce);
      row.ciphertext = Uint8Array.from(ciphertext);
    },
    waitForStatus(input: {
      until: (status: LinkStatusResult) => boolean;
      signal?: AbortSignal;
    }): Promise<LinkStatusResult> {
      relay.waits += 1;
      if (input.signal?.aborted === true) return Promise.reject(new LinkClientError("aborted"));
      if (input.until({ ...row })) return Promise.resolve({ ...row });
      return new Promise((resolve) =>
        relay.waiters.push({ until: input.until, resolve: () => resolve({ ...row }) })
      );
    },
    release(): void {
      for (const waiter of relay.waiters.splice(0))
        if (waiter.until({ ...row })) waiter.resolve();
        else relay.waiters.push(waiter);
    }
  };
  return relay;
}

async function poll(relay: ReturnType<typeof makeRelay>, times = 1): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      relay.release();
      for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
    });
  }
}

const boards: { unmount: () => void }[] = [];

afterEach(() => boards.splice(0).forEach((board) => board.unmount()));

function setup(role: PairRole = "new", secret?: Uint8Array, relay = makeRelay({ now: NOW })) {
  let current: UsePairingResult | null = null;
  function Probe() {
    current = usePairing({
      role,
      client: relay as unknown as LinkClient,
      scanCapable: false,
      accountSecret: secret,
      now: () => relay.clock.now,
      onGuestLinked: (linked) => {
        if (relay.linkedError !== null) throw relay.linkedError;
        relay.linked.push(Uint8Array.from(linked));
        if (relay.holdLinked)
          return new Promise<void>((resolve) => {
            relay.linkedGate = resolve;
          });
      },
      onHostSent: () => {
        relay.hostSent += 1;
        if (relay.hostSentError !== null) throw relay.hostSentError;
      }
    });
    return null;
  }
  let renderer: ReactTestRenderer | null = null;
  let stopped = false;
  act(() => {
    renderer = create(createElement(Probe));
  });
  const board = {
    clock: relay.clock,
    relay,
    api: () => current as UsePairingResult,
    unmount: () => {
      if (stopped) return;
      stopped = true;
      if (renderer !== null) act(() => renderer?.unmount());
    }
  };
  boards.push(board);
  return board;
}

test("present starts the session and shows the QR immediately; scan and type create nothing", async () => {
  const { relay, api } = setup();
  await act(async () => api().start("present"));
  expect(api().step).toBe("present");
  expect(api().revealed).toBe(true);
  expect(relay.creates).toBe(1);
  const qr = decodeLinkQrV2(api().qrValue as string);
  expect(relay.code).toBe(api().code as string);
  expect(relay.code).toMatch(/^\d{6}$/);
  expect(qr?.presenterPub).toEqual(relay.pub as Uint8Array);
  expect(api().expiresAt).toBe(new Date(NOW + 120_000).toISOString());

  await act(async () => api().start("scan"));
  expect(api().revealed).toBe(false);
  await act(async () => api().start("type"));
  expect(api().revealed).toBe(false);
  expect(relay.creates).toBe(1);

  await act(async () => api().setMode("present"));
  expect(api().revealed).toBe(true);
  expect(relay.creates).toBe(2);
});

test("hide stops the timer and the pre-hide proof stops matching", async () => {
  jest.useFakeTimers();
  try {
    const { clock, relay, api, unmount } = setup();
    await act(async () => {
      api().start("present");
      await api().revealQr();
    });
    const token = decodeLinkQrV2(api().qrValue as string)?.token as Uint8Array;
    const code = api().code as string;
    expect(matching(api(), token)).toEqual(token);
    expect(api().matchJoinProof(token, SCANNER_PUB)).toBeNull();
    expect(jest.getTimerCount()).toBe(1);

    act(() => api().hideQr());
    expect(jest.getTimerCount()).toBe(0);
    expect(api().revealed).toBe(false);
    expect(api().qrValue).toBeNull();
    expect(api().code).toBeNull();
    expect(matching(api(), token)).toBeNull();

    await act(async () => {
      clock.now += 31_000;
      jest.advanceTimersByTime(31_000);
    });
    expect(api().qrValue).toBeNull();

    await act(async () => api().revealQr());
    expect(relay.creates).toBe(1);
    expect(api().code).toBe(code);
    expect(matching(api(), token)).toBeNull();
    const minted = decodeLinkQrV2(api().qrValue as string)?.token as Uint8Array;
    expect(matching(api(), minted)).toEqual(minted);

    act(() => api().hideQr());
    clock.now += 120_001;
    await act(async () => api().revealQr());
    expect(relay.creates).toBe(2);

    unmount();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("rotates at 30 s, accepts the retired proof at 35 s, and rejects it after", async () => {
  jest.useFakeTimers();
  try {
    const { clock, api, unmount } = setup();
    await act(async () => {
      api().start("present");
      await api().revealQr();
    });
    const first = decodeLinkQrV2(api().qrValue as string)?.token as Uint8Array;
    await act(async () => {
      clock.now += 29_000;
      jest.advanceTimersByTime(29_000);
    });
    expect(matching(api(), first)).toEqual(first);
    expect(api().secondsUntilRotate).toBe(1);

    await act(async () => {
      clock.now += 1_000;
      jest.advanceTimersByTime(1_000);
    });
    const second = decodeLinkQrV2(api().qrValue as string)?.token as Uint8Array;
    expect(second).not.toEqual(first);
    expect(matching(api(), first)).toEqual(first);
    expect(api().secondsUntilRotate).toBe(30);

    expect(matching(api(), first, NOW + 35_000)).toEqual(first);
    expect(matching(api(), first, NOW + 35_001)).toBeNull();
    expect(matching(api(), first, NOW + 36_000)).toBeNull();

    await act(async () => {
      clock.now += 6_000;
      jest.advanceTimersByTime(6_000);
    });
    expect(matching(api(), first)).toBeNull();
    expect(matching(api(), second)).toEqual(second);
    expect(api().secondsUntilRotate).toBe(24);

    unmount();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

async function present(secret?: Uint8Array) {
  const presenter = setup("existing", secret);
  await act(async () => {
    presenter.api().start("present");
    await presenter.api().revealQr();
  });
  return presenter;
}
async function pair(
  kind: "qr" | "type",
  secret?: Uint8Array,
  before?: (relay: ReturnType<typeof makeRelay>) => void,
  hostSide: "presenter" | "scanner" = "presenter"
) {
  const presenter = await present(hostSide === "presenter" ? secret : undefined);
  const scanner = setup("new", hostSide === "scanner" ? ACCOUNT : undefined, presenter.relay);
  before?.(presenter.relay);
  await act(async () => {
    scanner.api().start(kind === "qr" ? "scan" : "type");
    await (kind === "qr"
      ? scanner.api().acceptScan(presenter.api().qrValue as string)
      : scanner.api().submitCode(presenter.api().code as string));
  });
  return { presenter, scanner, relay: presenter.relay };
}

test("qr join carries a valid proof and keyConfirm; both sides confirm with no words", async () => {
  const { presenter, scanner, relay } = await pair("qr", ACCOUNT);
  expect(relay.waits).toBe(2);
  await poll(relay, 3);
  const join = relay.joins[0] as Extract<JoinLinkSessionInput, { mode: "qr" }>;
  const token = decodeLinkQrV2(presenter.api().qrValue as string)?.token as Uint8Array;
  const scannerPub = relay.row.joinerPub as Uint8Array;
  expect(join.mode).toBe("qr");
  expect(verifyLinkJoinProof(token, SESSION_ID, scannerPub, join.proof)).toBe(true);
  expect(join.keyConfirm).toHaveLength(32);
  expect(relay.row.scannerMode).toBe("qr");
  expect(presenter.api().handshake.words).toBeNull();
  expect(scanner.api().handshake.words).toBeNull();
  expect(presenter.api().handshake.confirmed && scanner.api().handshake.confirmed).toBe(true);
});

test("typed path shows five words both ways and posts the presenter confirmation", async () => {
  const first = await pair("type", ACCOUNT);
  await poll(first.relay, 2);
  const words = first.presenter.api().handshake.words as string;
  expect(words.split(" ")).toHaveLength(5);
  expect(first.scanner.api().handshake.words).toBe(words);
  expect(first.relay.joins[0]?.mode).toBe("code");
  expect((first.relay.joins[0] as { proof?: Uint8Array }).proof).toBeUndefined();
  expect(first.relay.confirms).toHaveLength(1);

  const second = await pair("type", undefined, undefined, "scanner");
  await poll(second.relay, 2);
  expect(second.presenter.api().handshake.host).toBe(false);
  expect(second.scanner.api().handshake.host).toBe(true);
  expect(second.presenter.api().handshake.words).toBe(second.scanner.api().handshake.words);
  expect(second.relay.confirms).toHaveLength(1);
});

test("a substituted presenter key cannot make the real presenter confirm", async () => {
  const { presenter, scanner, relay } = await pair(
    "type",
    undefined,
    (relay) => {
      relay.lookupPub = FAKE_PUB;
    },
    "scanner"
  );
  const real = decodeLinkQrV2(presenter.api().qrValue as string)?.presenterPub as Uint8Array;
  await poll(relay, 2);
  expect(presenter.api().error).toBe(PAIR_CONFIRM_FAILED);
  expect(presenter.api().handshake.confirmed).toBe(false);
  expect(relay.confirms).toHaveLength(0);
  const peer = relay.row.joinerPub as Uint8Array;
  relay.row.presenterConfirm = linkPresenterConfirm(
    deriveLinkKeyV2({ secret: FAKE_SECRET, peerPublic: peer, sessionId: SESSION_ID, mode: "code" }),
    SESSION_ID,
    FAKE_PUB,
    peer
  );
  await poll(relay, 2);
  expect(scanner.api().handshake.words).not.toBe(linkMatchPhraseV3(real, peer, SESSION_ID));
  expect(relay.sends).toHaveLength(0);
  expect(relay.row.ciphertext).toBeNull();
  expect(relay.linked).toHaveLength(0);
  // Accepted residual: after the human confirms, the host sends to the relay.
  await act(async () => {
    scanner.api().confirmSend();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(relay.sends).toHaveLength(1);
  expect(relay.linked).toHaveLength(0);
});

test("keyConfirm, presenterConfirm, and expiry fail closed", async () => {
  const first = await pair("type", ACCOUNT);
  const wrong = Uint8Array.from(first.relay.row.keyConfirm as Uint8Array);
  wrong[0] ^= 1;
  first.relay.row.keyConfirm = wrong;
  await poll(first.relay, 1);
  expect(first.relay.confirms).toHaveLength(0);
  expect(first.presenter.api().handshake.confirmed).toBe(false);
  expect(first.relay.sends).toHaveLength(0);

  const second = await pair("type", ACCOUNT);
  second.relay.holdConfirm = true;
  await poll(second.relay, 1);
  expect(second.scanner.api().handshake.confirmed).toBe(false);
  expect(second.scanner.api().error).toBeNull();
  expect(second.relay.sends).toHaveLength(0);
  expect(second.relay.linked).toHaveLength(0);
  second.relay.confirmValue = new Uint8Array(32).fill(7);
  second.relay.holdConfirm = false;
  second.relay.gate?.();
  await poll(second.relay, 2);
  expect(second.scanner.api().error).toBe(PAIR_CONFIRM_FAILED);
  expect(second.scanner.api().handshake.confirmed).toBe(false);
  expect(second.relay.sends).toHaveLength(0);
  expect(second.relay.linked).toHaveLength(0);

  const third = await pair("type", ACCOUNT);
  third.relay.row.status = "expired";
  await poll(third.relay, 1);
  expect(third.presenter.api().step).toBe("expired");
});

test("legacy qr, v1 lookup, and null mode fail closed", async () => {
  const legacy = setup();
  await act(async () => legacy.api().acceptScan(encodeLinkQr(SESSION_ID, REAL_PUB)));
  expect(legacy.api().error).toBe(PAIR_LEGACY_UPDATE);

  const v1 = setup();
  v1.relay.lookupVersion = 1;
  await act(async () => v1.api().submitCode("123456"));
  expect(v1.api().error).toBe(PAIR_LEGACY_UPDATE);

  const nullMode = setup();
  nullMode.relay.joinMode = null;
  await act(async () => nullMode.api().submitCode("123456"));
  await poll(nullMode.relay, 1);
  expect(nullMode.api().error).toBe(PAIR_LEGACY_UPDATE);
});

test("a joined row with no scanner mode fails closed on the presenter", async () => {
  const presenter = await present(ACCOUNT);
  presenter.relay.row.joinerPub = x25519.getPublicKey(new Uint8Array(32).fill(44));
  presenter.relay.row.scannerMode = null;
  presenter.relay.row.keyConfirm = null;
  await poll(presenter.relay, 1);
  expect(presenter.api().error).toBe(PAIR_LEGACY_UPDATE);
});

test("a proof from an unrelated token is rejected", async () => {
  const presenter = await present(ACCOUNT);
  const peer = x25519.getPublicKey(new Uint8Array(32).fill(43));
  presenter.relay.row.joinerPub = peer;
  presenter.relay.row.scannerMode = "qr";
  presenter.relay.row.joinProof = linkJoinProof(new Uint8Array(16).fill(9), SESSION_ID, peer);
  presenter.relay.row.keyConfirm = new Uint8Array(32);
  presenter.relay.row.status = "joined";
  await poll(presenter.relay, 1);
  expect(presenter.api().error).toBe(PAIR_QR_CHANGED);
  expect(presenter.relay.confirms).toHaveLength(0);
  expect(presenter.api().handshake.confirmed).toBe(false);
});

test("an abort during confirmPresenter leaves no state or timer", async () => {
  jest.useFakeTimers();
  try {
    const { presenter, relay } = await pair("type", ACCOUNT);
    relay.holdConfirm = true;
    await poll(relay, 1);
    expect(relay.confirms).toHaveLength(1);
    act(() => presenter.api().start("scan"));
    relay.holdConfirm = false;
    relay.gate?.();
    await act(async () => {
      for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
    });
    expect(presenter.api().step).toBe("scan");
    expect(presenter.api().handshake.confirmed).toBe(false);
    presenter.unmount();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("host presents qr: sends after confirmation; guest stores; no words", async () => {
  const { presenter, scanner, relay } = await pair("qr", ACCOUNT);
  await poll(relay, 3);
  expect(relay.sends).toHaveLength(1);
  expect(relay.hostSent).toBe(1);
  expect(relay.linked).toHaveLength(1);
  expect(relay.linked[0]).toEqual(ACCOUNT);
  expect(presenter.api().step).toBe("doneHost");
  expect(scanner.api().step).toBe("doneGuest");
  expect(presenter.api().words).toBeNull();
  expect(scanner.api().words).toBeNull();
});

test("host presents code: five words; send waits for confirmSend; guest waits for confirmStore", async () => {
  const { presenter, scanner, relay } = await pair("type", ACCOUNT);
  await poll(relay, 2);
  expect(relay.sends).toHaveLength(0);
  const words = presenter.api().words as string;
  expect(words.split(" ")).toHaveLength(5);
  expect(scanner.api().words).toBe(words);
  await act(async () => {
    presenter.api().confirmSend();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  await poll(relay, 2);
  expect(relay.sends).toHaveLength(1);
  expect(relay.hostSent).toBe(1);
  expect(relay.linked).toHaveLength(0);
  expect(scanner.api().step).toBe("storing");
  await act(async () => {
    scanner.api().confirmStore();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(relay.linked).toHaveLength(1);
  expect(scanner.api().step).toBe("doneGuest");
});

test("a failed store can be retried without re-pairing", async () => {
  const { presenter, scanner, relay } = await pair("type", ACCOUNT);
  await poll(relay, 2);
  await act(async () => {
    presenter.api().confirmSend();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  await poll(relay, 2);
  relay.linkedError = new Error("storage failed");
  await act(async () => {
    scanner.api().confirmStore();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(scanner.api().error).toBe(PAIR_CONFIRM_FAILED);
  expect(scanner.api().step).toBe("storing");
  expect(relay.linked).toHaveLength(0);
  relay.linkedError = null;
  await act(async () => {
    scanner.api().confirmStore();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(relay.linked).toHaveLength(1);
  expect(scanner.api().error).toBeNull();
  expect(scanner.api().step).toBe("doneGuest");
});

test("guest presents qr: host sends after confirmation; guest stores", async () => {
  const { presenter, scanner, relay } = await pair("qr", undefined, undefined, "scanner");
  await poll(relay, 3);
  expect(relay.sends).toHaveLength(1);
  expect(relay.hostSent).toBe(1);
  expect(relay.linked).toHaveLength(1);
  expect(scanner.api().step).toBe("doneHost");
  expect(presenter.api().step).toBe("doneGuest");
  expect(presenter.api().words).toBeNull();
});

test("guest presents code: host waits for confirmSend; guest waits for confirmStore", async () => {
  const { presenter, scanner, relay } = await pair("type", undefined, undefined, "scanner");
  await poll(relay, 2);
  expect(relay.sends).toHaveLength(0);
  expect(presenter.api().words).toBe(scanner.api().words);
  await act(async () => {
    scanner.api().confirmSend();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  await poll(relay, 2);
  expect(relay.linked).toHaveLength(0);
  expect(presenter.api().step).toBe("storing");
  await act(async () => {
    presenter.api().confirmStore();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(relay.linked).toHaveLength(1);
});

test("hiding after the proof verifies does not abort the handshake", async () => {
  const { presenter, relay } = await pair("qr", ACCOUNT);
  relay.holdConfirm = true;
  await poll(relay, 1);
  act(() => presenter.api().hideQr());
  expect(presenter.api().qrValue).toBeNull();
  relay.holdConfirm = false;
  relay.gate?.();
  await poll(relay, 3);
  expect(presenter.api().error).toBeNull();
  expect(relay.sends).toHaveLength(1);
  expect(relay.linked).toHaveLength(1);
});

test("confirmStore is idempotent while onGuestLinked is in flight", async () => {
  const { presenter, scanner, relay } = await pair("type", ACCOUNT);
  await poll(relay, 2);
  await act(async () => {
    presenter.api().confirmSend();
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  await poll(relay, 2);
  expect(scanner.api().step).toBe("storing");
  relay.holdLinked = true;
  act(() => {
    scanner.api().confirmStore();
    scanner.api().confirmStore();
  });
  expect(relay.linked).toHaveLength(1);
  relay.linkedGate?.();
  await act(async () => {
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
  expect(relay.linked).toHaveLength(1);
  expect(scanner.api().step).toBe("doneGuest");
});
test("a rejecting onHostSent still reaches doneHost", async () => {
  const { presenter, relay } = await pair("qr", ACCOUNT);
  relay.hostSentError = new Error("bookkeeping failed");
  await poll(relay, 3);
  expect(relay.sends).toHaveLength(1);
  expect(relay.hostSent).toBe(1);
  expect(presenter.api().error).toBeNull();
  expect(presenter.api().step).toBe("doneHost");
});

test("the host stops polling after confirmation", async () => {
  const { relay } = await pair("type", ACCOUNT);
  const before = relay.waits;
  await poll(relay, 2);
  expect(relay.waits).toBe(before + 1);
  jest.useFakeTimers();
  try {
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
  } finally {
    jest.useRealTimers();
  }
  expect(relay.waits).toBe(before + 1);
});

test("setMode abandons the presenter session; a later reveal starts a new one", async () => {
  jest.useFakeTimers();
  try {
    const { relay, api } = setup();
    await act(async () => {
      api().start("present");
      await api().revealQr();
    });
    expect(api().qrValue).not.toBeNull();
    expect(jest.getTimerCount()).toBe(1);
    await act(async () => api().setMode("scan"));
    expect(api().step).toBe("scan");
    expect(api().qrValue).toBeNull();
    expect(api().code).toBeNull();
    expect(api().secondsUntilRotate).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    const waits = relay.waits;
    await poll(relay, 1);
    expect(relay.waits).toBe(waits);
    await act(async () => api().setMode("present"));
    await act(async () => api().revealQr());
    expect(relay.creates).toBe(2);
    expect(api().qrValue).not.toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

test("setMode is a no-op once a peer has joined", async () => {
  const { presenter, relay } = await pair("type", ACCOUNT);
  await poll(relay, 2);
  const step = presenter.api().step;
  act(() => presenter.api().setMode("scan"));
  expect(presenter.api().step).toBe(step);
  expect(presenter.api().handshake.confirmed).toBe(true);
});

test("a v1 create response fails with the update message and no QR", async () => {
  const { relay, api } = setup();
  relay.createVersion = 1;
  await act(async () => {
    api().start("present");
    await api().revealQr();
  });
  expect(api().error).toBe(PAIR_LEGACY_UPDATE);
  expect(api().step).toBe("error");
  expect(api().qrValue).toBeNull();
  expect(relay.creates).toBe(1);
});

test("failCamera keeps scan and shows the exact message", async () => {
  const { api } = setup();
  await act(async () => api().start("scan"));
  act(() => api().failCamera("denied"));
  expect(api().step).toBe("scan");
  expect(api().error).toBe(cameraErrorMessage("denied"));
  act(() => api().failCamera("unsupported"));
  expect(api().error).toBe(cameraErrorMessage("unsupported"));
  act(() => api().failCamera("unavailable"));
  expect(api().error).toBe(cameraErrorMessage("unavailable"));
});

test("cancel returns to idle and stops the timer", async () => {
  jest.useFakeTimers();
  try {
    const { api } = setup();
    await act(async () => {
      api().start("present");
      await api().revealQr();
    });
    expect(jest.getTimerCount()).toBe(1);
    await act(async () => api().cancel());
    expect(api().step).toBe("idle");
    expect(api().qrValue).toBeNull();
    expect(api().code).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("a rejected QR store resets instead of retaining the secret", async () => {
  const { scanner, relay } = await pair("qr", ACCOUNT);
  relay.linkedError = new Error("storage failed");
  await poll(relay, 3);
  expect(scanner.api().error).toBe(PAIR_CONFIRM_FAILED);
  expect(scanner.api().step).toBe("error");
  expect(relay.linked).toHaveLength(0);
  act(() => scanner.api().confirmStore());
  expect(relay.linked).toHaveLength(0);
});
