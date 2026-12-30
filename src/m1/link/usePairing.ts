/**
 * Pairing session lifecycle: presenting starts the rotating bearer token
 * immediately, while scanning and typing make no relay request until submit.
 * Tokens rotate every 30 s with a 5 s previous window, and hiding drops both.
 * The default mode is fixed at mount; layer (d) owns changes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { cameraErrorMessage, type CameraErrorCode } from "./camera";
import { LinkClientError, type LinkClient, type LinkStatusResult } from "./client";
import {
  LINK_QR_GRACE_MS,
  LINK_QR_ROTATE_MS,
  defaultPairMode,
  type PairMode,
  type PairRole
} from "./pairing";
import {
  createLinkCode,
  createLinkKeyPair,
  createLinkToken,
  decodeLinkQrV2,
  deriveLinkKeyV2,
  encodeLinkQrV2,
  isLegacyLinkQr,
  linkAad,
  linkJoinProof,
  linkKeyConfirm,
  linkMatchPhraseV3,
  linkPresenterConfirm,
  openAccountSecret,
  prepareLinkSecretV2,
  releaseLinkSecret,
  type LinkMode,
  type PreparedLinkSecret,
  verifyLinkJoinProof,
  verifyLinkKeyConfirm,
  verifyLinkPresenterConfirm
} from "./protocol";

export type PairStep =
  | "idle"
  | "creating"
  | "present"
  | "scan"
  | "type"
  | "joining"
  | "waiting"
  | "verify"
  | "sending"
  | "sent"
  | "storing"
  | "doneHost"
  | "doneGuest"
  | "expired"
  | "error";

export const PAIR_CONFIRM_FAILED = "We couldn't confirm the link. Start again.";
export const PAIR_QR_CHANGED = "That QR code just changed. Show a new one.";
export const PAIR_LEGACY_UPDATE = "Update Cottage on both devices to link them.";
export const PAIR_SCAN_FAILED = "We couldn't read that QR code. Try again.";
export const PAIR_CODE_MISSED = "That code didn't work. Check it and try again.";

export interface PairingHandshake {
  readonly side: "presenter" | "scanner" | null;
  readonly host: boolean;
  readonly peerJoined: boolean;
  readonly confirmed: boolean;
  readonly sent: boolean;
  readonly stored: boolean;
  readonly words: string | null;
  readonly sessionId: string | null;
  readonly sessionMode: LinkMode | null;
}

export interface UsePairingInput {
  readonly role: PairRole;
  readonly client: LinkClient;
  readonly scanCapable: boolean;
  readonly accountSecret?: Uint8Array;
  readonly onGuestLinked?: (accountSecret: Uint8Array) => Promise<void> | void;
  readonly onHostSent?: () => Promise<void> | void;
  readonly now?: () => number;
}

type MatchProof = (proof: Uint8Array, key: Uint8Array, at?: number) => Uint8Array | null;

export interface UsePairingResult {
  readonly mode: PairMode;
  readonly step: PairStep;
  readonly revealed: boolean;
  readonly qrValue: string | null;
  readonly code: string | null;
  readonly expiresAt: string | null;
  readonly secondsUntilRotate: number;
  readonly error: string | null;
  readonly start: (mode: PairMode) => void;
  readonly revealQr: () => Promise<void>;
  readonly hideQr: () => void;
  readonly matchJoinProof: MatchProof;
  readonly handshake: PairingHandshake;
  readonly acceptScan: (payload: string) => Promise<void>;
  readonly submitCode: (code: string) => Promise<void>;
  readonly words: string | null;
  readonly setMode: (mode: PairMode) => void;
  readonly failCamera: (code: CameraErrorCode) => void;
  readonly cancel: () => void;
  readonly confirmSend: () => void;
  readonly confirmStore: () => void;
}

export interface PairingTokenRing {
  readonly current: Uint8Array | null;
  readonly previous: Uint8Array | null;
  readonly previousExpiresAt: number;
  readonly nextRotationAt: number;
}

export const EMPTY_TOKEN_RING: PairingTokenRing = {
  current: null,
  previous: null,
  previousExpiresAt: 0,
  nextRotationAt: 0
};

export function createTokenRing(now: number): PairingTokenRing {
  return {
    current: createLinkToken(),
    previous: null,
    previousExpiresAt: 0,
    nextRotationAt: now + LINK_QR_ROTATE_MS
  };
}

/** Rotates the ring and zeroes the token it retires. */
export function rotateTokenRing(ring: PairingTokenRing, now: number): PairingTokenRing {
  ring.previous?.fill(0);
  return {
    ...createTokenRing(now),
    previous: ring.current,
    previousExpiresAt: now + LINK_QR_GRACE_MS
  };
}

/** Current token, then the previous one only inside its 5 s grace. */
export function matchTokenRing(
  ring: PairingTokenRing,
  proof: Uint8Array,
  sessionId: string,
  scannerPub: Uint8Array,
  now: number
): Uint8Array | null {
  const { current, previous, previousExpiresAt } = ring;
  if (current !== null && verifyLinkJoinProof(current, sessionId, scannerPub, proof))
    return current;
  if (previous !== null && now <= previousExpiresAt) {
    if (verifyLinkJoinProof(previous, sessionId, scannerPub, proof)) return previous;
  }
  return null;
}

export function secondsUntilRotate(ring: PairingTokenRing, now: number): number {
  return ring.current === null ? 0 : Math.ceil(Math.max(0, ring.nextRotationAt - now) / 1000);
}

interface View {
  mode: PairMode;
  step: PairStep;
  revealed: boolean;
  qrValue: string | null;
  code: string | null;
  expiresAt: string | null;
  secondsUntilRotate: number;
  error: string | null;
  handshake: PairingHandshake;
}

const EMPTY_VIEW: Omit<View, "mode"> = {
  step: "idle",
  revealed: false,
  qrValue: null,
  code: null,
  expiresAt: null,
  secondsUntilRotate: 0,
  error: null,
  handshake: {
    side: null,
    host: false,
    peerJoined: false,
    confirmed: false,
    sent: false,
    stored: false,
    words: null,
    sessionId: null,
    sessionMode: null
  }
};

interface Run {
  generation: number;
  sessionId: string | null;
  expiresAtMs: number | null;
  code: string | null;
  localSecret: Uint8Array | null;
  localPublic: Uint8Array | null;
  ring: PairingTokenRing;
  side: "presenter" | "scanner" | null;
  presenterPub: Uint8Array | null;
  scannerPub: Uint8Array | null;
  mode: LinkMode | null;
  key: Uint8Array | null;
  token: Uint8Array | null;
  prepared: PreparedLinkSecret | null;
  openedSecret: Uint8Array | null;
  confirmed: boolean;
  sent: boolean;
  stored: boolean;
}

function blankRun(generation: number): Run {
  return {
    generation,
    sessionId: null,
    expiresAtMs: null,
    code: null,
    localSecret: null,
    localPublic: null,
    ring: EMPTY_TOKEN_RING,
    side: null,
    presenterPub: null,
    scannerPub: null,
    mode: null,
    key: null,
    token: null,
    prepared: null,
    openedSecret: null,
    confirmed: false,
    sent: false,
    stored: false
  };
}

function createEngine(input: () => UsePairingInput, emit: (view: View) => void) {
  let view: View = { ...EMPTY_VIEW, mode: defaultPairMode(input().role, input().scanCapable) };
  let run = blankRun(0);
  let alive = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let poll: AbortController | null = null;
  const state = (): PairingHandshake => ({
    side: run.side,
    host: input().accountSecret !== undefined,
    peerJoined: run.scannerPub !== null,
    confirmed: run.confirmed,
    sent: run.sent,
    stored: run.stored,
    words:
      run.mode === "code" && run.presenterPub && run.scannerPub && run.sessionId
        ? linkMatchPhraseV3(run.presenterPub, run.scannerPub, run.sessionId)
        : null,
    sessionId: run.sessionId,
    sessionMode: run.mode
  });

  const now = (): number => input().now?.() ?? Date.now();
  const set = (patch: Partial<View>): void => {
    view = { ...view, ...patch };
    emit(view);
  };
  const stopTimer = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const dropRing = (): void => {
    run.ring.current?.fill(0);
    run.ring.previous?.fill(0);
    run.ring = EMPTY_TOKEN_RING;
  };
  const stopPoll = (): void => {
    poll?.abort();
    poll = null;
  };
  const isHost = (): boolean => input().accountSecret !== undefined;
  const reset = (): void => {
    run.generation += 1;
    stopTimer();
    stopPoll();
    run.localSecret?.fill(0);
    run.key?.fill(0);
    run.token?.fill(0);
    run.prepared?.key.fill(0);
    run.openedSecret?.fill(0);
    dropRing();
    run = blankRun(run.generation);
  };
  const fail = (message: string): void => {
    reset();
    set({ ...EMPTY_VIEW, mode: view.mode, step: "error", error: message, handshake: state() });
  };
  const expire = (): void => {
    reset();
    set({ ...EMPTY_VIEW, mode: view.mode, step: "expired", handshake: state() });
  };
  const present = (patch: Partial<View>): View => ({
    ...EMPTY_VIEW,
    mode: "present",
    step: "present",
    revealed: true,
    handshake: state(),
    ...patch
  });
  const qr = (): string | null => {
    if (run.sessionId === null || run.localPublic === null || run.ring.current === null)
      return null;
    return encodeLinkQrV2(run.sessionId, run.localPublic, run.ring.current);
  };
  const matchJoinProof: MatchProof = (proof, scannerPub, at = now()) =>
    run.sessionId === null ? null : matchTokenRing(run.ring, proof, run.sessionId, scannerPub, at);
  const deriveKey = (mode: LinkMode, peerPublic: Uint8Array, token?: Uint8Array): Uint8Array =>
    deriveLinkKeyV2({
      secret: run.localSecret as Uint8Array,
      peerPublic,
      sessionId: run.sessionId as string,
      mode,
      ...(token === undefined ? {} : { token })
    });
  const startTimer = (): void => {
    stopTimer();
    const tick = (): void => {
      if (!alive || !view.revealed) return;
      const at = now();
      try {
        let qrValue = view.qrValue;
        if (run.ring.current !== null && at >= run.ring.nextRotationAt) {
          run.ring = rotateTokenRing(run.ring, at);
          qrValue = qr();
        }
        set({ qrValue, secondsUntilRotate: secondsUntilRotate(run.ring, at) });
      } catch {
        fail("We couldn't refresh the QR code. Try again.");
      }
    };
    tick();
    if (view.revealed) timer = setInterval(tick, 1000);
  };

  const preparedSecret = (): PreparedLinkSecret => {
    if (run.prepared !== null) return run.prepared;
    run.prepared = prepareLinkSecretV2({
      localSecret: run.localSecret as Uint8Array,
      peerPublic:
        run.side === "presenter"
          ? (run.scannerPub as Uint8Array)
          : (run.presenterPub as Uint8Array),
      presenterPub: run.presenterPub as Uint8Array,
      scannerPub: run.scannerPub as Uint8Array,
      sessionId: run.sessionId as string,
      accountSecret: input().accountSecret as Uint8Array,
      mode: run.mode as LinkMode,
      ...(run.token === null ? {} : { token: run.token })
    });
    return run.prepared;
  };

  const send = async (): Promise<void> => {
    if (run.sent || !isHost()) return;
    const sessionId = run.sessionId;
    const presenterPub = run.presenterPub;
    const scannerPub = run.scannerPub;
    if (sessionId === null || presenterPub === null || scannerPub === null || run.mode === null)
      return;
    const accountSecret = input().accountSecret as Uint8Array;
    const generation = run.generation;
    set({ step: "sending", handshake: state() });
    try {
      const prepared = preparedSecret();
      const sealed = releaseLinkSecret(prepared, accountSecret);
      await input().client.sendSecret(sessionId, sealed.nonce, sealed.ciphertext);
    } catch {
      if (alive && generation === run.generation) fail(PAIR_CONFIRM_FAILED);
      return;
    }
    if (!alive || generation !== run.generation) return;
    run.sent = true;
    set({ step: "sent", handshake: state() });
    try {
      await input().onHostSent?.();
    } catch {
      // The secret has already moved; completion bookkeeping must not fail the send.
    }
    if (!alive || generation !== run.generation) return;
    set({ step: "doneHost", handshake: state() });
  };

  const openDecryptedSecret = (status: LinkStatusResult): void => {
    if (run.openedSecret !== null) return;
    try {
      run.openedSecret = openAccountSecret(
        run.key as Uint8Array,
        status.nonce as Uint8Array,
        status.ciphertext as Uint8Array,
        linkAad(
          run.sessionId as string,
          run.presenterPub as Uint8Array,
          run.scannerPub as Uint8Array
        )
      );
    } catch {
      fail(PAIR_CONFIRM_FAILED);
    }
  };

  const store = async (): Promise<void> => {
    const secret = run.openedSecret;
    if (run.stored || secret === null) return;
    const generation = run.generation;
    run.stored = true;
    try {
      await input().onGuestLinked?.(Uint8Array.from(secret));
    } catch {
      run.stored = false;
      if (alive && generation === run.generation) {
        if (run.mode === "qr") fail(PAIR_CONFIRM_FAILED);
        else set({ error: PAIR_CONFIRM_FAILED, handshake: state() });
      }
      return;
    }
    if (!alive || generation !== run.generation) return;
    secret.fill(0);
    run.openedSecret = null;
    set({ step: "doneGuest", error: null, handshake: state() });
  };

  const advance = async (status: LinkStatusResult): Promise<void> => {
    if (!run.confirmed) return;
    if (isHost()) {
      if (run.sent) return;
      if (run.mode === "qr") await send();
      else set({ step: "verify", handshake: state() });
      return;
    }
    if (run.openedSecret !== null) return;
    if (status.nonce === null || status.ciphertext === null) return;
    if (status.presenterConfirm === null || run.key === null) return;
    if (
      !verifyLinkPresenterConfirm(
        run.key,
        run.sessionId as string,
        run.presenterPub as Uint8Array,
        run.scannerPub as Uint8Array,
        status.presenterConfirm
      )
    )
      return fail(PAIR_CONFIRM_FAILED);
    openDecryptedSecret(status);
    if (run.openedSecret === null) return;
    if (run.mode === "qr") await store();
    else set({ step: "storing", handshake: state() });
  };

  const presenterJoined = async (status: LinkStatusResult): Promise<void> => {
    const peer = status.joinerPub;
    if (peer === null) return;
    if (status.scannerMode === null) return fail(PAIR_LEGACY_UPDATE);
    run.mode = status.scannerMode;
    run.scannerPub = peer;
    if (status.keyConfirm === null) return fail(PAIR_CONFIRM_FAILED);
    if (run.key === null) {
      let token: Uint8Array | undefined;
      if (run.mode === "qr") {
        const matched =
          status.joinProof === null ? null : matchJoinProof(status.joinProof, peer, now());
        if (matched === null) return fail(PAIR_QR_CHANGED);
        run.token = Uint8Array.from(matched);
        token = run.token;
      }
      run.key = deriveKey(run.mode, peer, token);
    }
    const sessionId = run.sessionId as string;
    const presenterPub = run.localPublic as Uint8Array;
    if (!verifyLinkKeyConfirm(run.key, sessionId, presenterPub, peer, status.keyConfirm))
      return fail(PAIR_CONFIRM_FAILED);
    const generation = run.generation;
    set({ step: "verify", handshake: state() });
    await input().client.confirmPresenter(
      sessionId,
      linkPresenterConfirm(run.key, sessionId, presenterPub, peer)
    );
    if (!alive || generation !== run.generation || run.side !== "presenter") return;
    run.confirmed = true;
    set({ step: run.mode === "code" ? "verify" : "waiting", handshake: state() });
  };

  const scannerConfirmed = (status: LinkStatusResult): void => {
    if (status.scannerMode === null) return fail(PAIR_LEGACY_UPDATE);
    if (status.presenterConfirm === null || run.key === null) return;
    if (
      !verifyLinkPresenterConfirm(
        run.key,
        run.sessionId as string,
        run.presenterPub as Uint8Array,
        run.scannerPub as Uint8Array,
        status.presenterConfirm
      )
    )
      return fail(PAIR_CONFIRM_FAILED);
    run.confirmed = true;
    set({ step: run.mode === "code" ? "verify" : "waiting", handshake: state() });
  };

  const finished = (): boolean =>
    run.sent || run.stored || run.openedSecret !== null || (run.confirmed && isHost());

  const pollable = (value: LinkStatusResult): boolean => {
    if (value.pairVersion !== 2) return true;
    if (value.joinerPub === null) return false;
    if (value.scannerMode === null) return true;
    if (!run.confirmed)
      return run.side === "presenter" ? value.keyConfirm !== null : value.presenterConfirm !== null;
    return (
      !isHost() &&
      value.presenterConfirm !== null &&
      value.nonce !== null &&
      value.ciphertext !== null
    );
  };

  const startPoll = (): void => {
    stopPoll();
    const generation = run.generation;
    const sessionId = run.sessionId;
    if (sessionId === null) return;
    const controller = new AbortController();
    poll = controller;
    void (async () => {
      try {
        while (alive && generation === run.generation && !finished()) {
          const status = await input().client.waitForStatus({
            sessionId,
            until: pollable,
            signal: controller.signal
          });
          if (!alive || generation !== run.generation) return;
          if (status.status === "expired") return expire();
          if (status.pairVersion !== 2) return fail(PAIR_LEGACY_UPDATE);
          if (!run.confirmed) {
            if (run.side === "presenter") await presenterJoined(status);
            else scannerConfirmed(status);
          }
          if (!alive || generation !== run.generation) return;
          await advance(status);
        }
      } catch (error) {
        if (!alive || generation !== run.generation) return;
        if (error instanceof LinkClientError && error.code === "aborted") return;
        if (
          error instanceof LinkClientError &&
          (error.code === "expired" || error.code === "not-found")
        )
          return expire();
        fail(PAIR_CONFIRM_FAILED);
      }
    })();
  };

  const beginScanner = async (
    sessionId: string,
    presenterPub: Uint8Array,
    mode: LinkMode,
    token?: Uint8Array
  ): Promise<void> => {
    reset();
    const generation = run.generation;
    set({ ...EMPTY_VIEW, mode: view.mode, step: "joining", handshake: state() });
    try {
      const pair = createLinkKeyPair();
      run.side = "scanner";
      run.sessionId = sessionId;
      run.presenterPub = presenterPub;
      run.scannerPub = pair.public;
      run.localSecret = pair.secret;
      run.mode = mode;
      run.token = token === undefined ? null : Uint8Array.from(token);
      run.key = deriveKey(mode, presenterPub, token);
      const keyConfirm = linkKeyConfirm(run.key, sessionId, presenterPub, pair.public);
      await input().client.join(
        sessionId,
        pair.public,
        mode === "qr"
          ? {
              mode: "qr",
              proof: linkJoinProof(token as Uint8Array, sessionId, pair.public),
              keyConfirm
            }
          : { mode: "code", keyConfirm }
      );
      if (!alive || generation !== run.generation) return;
      set({ step: "waiting", handshake: state() });
      startPoll();
    } catch {
      if (alive && generation === run.generation) fail(PAIR_CONFIRM_FAILED);
    }
  };

  const acceptScan = async (payload: string): Promise<void> => {
    const parsed = decodeLinkQrV2(payload);
    if (parsed === null)
      return fail(isLegacyLinkQr(payload) ? PAIR_LEGACY_UPDATE : PAIR_SCAN_FAILED);
    set({ ...EMPTY_VIEW, mode: "scan", handshake: state() });
    await beginScanner(parsed.sessionId, parsed.presenterPub, "qr", parsed.token);
  };

  const submitCode = async (code: string): Promise<void> => {
    set({ ...EMPTY_VIEW, mode: "type", handshake: state() });
    try {
      const found = await input().client.lookup(code);
      if (!alive) return;
      if (found.pairVersion !== 2) return fail(PAIR_LEGACY_UPDATE);
      await beginScanner(found.sessionId, found.initiatorPub, "code");
    } catch (error) {
      if (!alive) return;
      fail(
        error instanceof LinkClientError && error.code === "not-found"
          ? PAIR_CODE_MISSED
          : PAIR_CONFIRM_FAILED
      );
    }
  };

  const failCamera = (code: CameraErrorCode): void => {
    set({ error: cameraErrorMessage(code) });
  };

  const cancel = (): void => {
    reset();
    set({ ...EMPTY_VIEW, mode: view.mode, step: "idle", handshake: state() });
  };

  const revealQr = async (): Promise<void> => {
    if (view.revealed || view.step === "creating" || view.mode !== "present") return;
    const at = now();
    if (run.expiresAtMs !== null && run.expiresAtMs > at) {
      try {
        run.ring = createTokenRing(at);
        const qrValue = qr();
        set(
          present({ qrValue, code: run.code, expiresAt: new Date(run.expiresAtMs).toISOString() })
        );
        startTimer();
        startPoll();
      } catch {
        fail("We couldn't create a link code. Try again.");
      }
      return;
    }

    reset();
    const generation = run.generation;
    set({ ...EMPTY_VIEW, mode: "present", step: "creating" });
    let pair: { secret: Uint8Array; public: Uint8Array } | null = null;
    let code = "";
    let session: Awaited<ReturnType<LinkClient["createSession"]>>;
    try {
      pair = createLinkKeyPair();
      code = createLinkCode();
      session = await input().client.createSession({ initiatorPub: pair.public, code });
    } catch {
      pair?.secret.fill(0);
      if (!alive || generation !== run.generation) return;
      fail("We couldn't create a link code. Try again.");
      return;
    }
    if (!alive || generation !== run.generation) {
      pair.secret.fill(0);
      return;
    }
    if (session.pairVersion !== 2) {
      pair.secret.fill(0);
      fail(PAIR_LEGACY_UPDATE);
      return;
    }
    try {
      run.sessionId = session.sessionId;
      run.expiresAtMs = session.expiresAt;
      run.code = code;
      run.localSecret = pair.secret;
      run.localPublic = pair.public;
      run.presenterPub = pair.public;
      run.ring = createTokenRing(now());
      run.side = "presenter";
      const qrValue = qr();
      set(
        present({
          qrValue,
          code,
          expiresAt: new Date(session.expiresAt).toISOString(),
          secondsUntilRotate: secondsUntilRotate(run.ring, now())
        })
      );
      startTimer();
      startPoll();
    } catch {
      fail("We couldn't create a link code. Try again.");
    }
  };

  const hideQr = (): void => {
    if (!view.revealed) return;
    stopTimer();
    dropRing();
    set({ revealed: false, qrValue: null, code: null, secondsUntilRotate: 0 });
  };

  const start = (mode: PairMode): void => {
    reset();
    set({ ...EMPTY_VIEW, mode, step: mode, handshake: state() });
    if (mode === "present") void revealQr();
  };

  const canSwitch = (): boolean =>
    run.scannerPub === null &&
    ["idle", "creating", "present", "scan", "type", "expired", "error"].includes(view.step);

  const setMode = (mode: PairMode): void => {
    if (!canSwitch() || mode === view.mode) return;
    reset();
    set({ ...EMPTY_VIEW, mode, step: mode, handshake: state() });
    if (mode === "present") void revealQr();
  };

  const confirmSend = (): void => {
    if (!isHost() || run.mode !== "code" || !run.confirmed || run.sent) return;
    void send();
  };

  const confirmStore = (): void => {
    if (isHost() || run.mode !== "code" || run.openedSecret === null || run.stored) return;
    void store();
  };

  return {
    attach: (): void => {
      alive = true;
    },
    dispose: (): void => {
      alive = false;
      stopTimer();
      stopPoll();
      run.localSecret?.fill(0);
      run.key?.fill(0);
      run.token?.fill(0);
      run.prepared?.key.fill(0);
      run.openedSecret?.fill(0);
      dropRing();
    },
    start,
    revealQr,
    hideQr,
    matchJoinProof,
    acceptScan,
    submitCode,
    setMode,
    failCamera,
    cancel,
    confirmSend,
    confirmStore
  };
}

export function usePairing(input: UsePairingInput): UsePairingResult {
  const latest = useRef(input);
  latest.current = input;
  const [view, setView] = useState<View>(() => ({
    ...EMPTY_VIEW,
    mode: defaultPairMode(input.role, input.scanCapable)
  }));
  const engineRef = useRef<ReturnType<typeof createEngine> | null>(null);
  if (engineRef.current === null) {
    engineRef.current = createEngine(() => latest.current, setView);
  }
  const engine = engineRef.current;

  useEffect(() => {
    engine.attach();
    return () => engine.dispose();
  }, [engine]);

  return {
    ...view,
    start: useCallback((mode: PairMode) => engine.start(mode), [engine]),
    revealQr: useCallback(() => engine.revealQr(), [engine]),
    hideQr: useCallback(() => engine.hideQr(), [engine]),
    matchJoinProof: useCallback<MatchProof>(
      (proof, scannerPub, at) => engine.matchJoinProof(proof, scannerPub, at),
      [engine]
    ),
    acceptScan: useCallback((payload: string) => engine.acceptScan(payload), [engine]),
    submitCode: useCallback((code: string) => engine.submitCode(code), [engine]),
    words: view.handshake.words,
    setMode: useCallback((mode: PairMode) => engine.setMode(mode), [engine]),
    failCamera: useCallback((code: CameraErrorCode) => engine.failCamera(code), [engine]),
    cancel: useCallback(() => engine.cancel(), [engine]),
    confirmSend: useCallback(() => engine.confirmSend(), [engine]),
    confirmStore: useCallback(() => engine.confirmStore(), [engine])
  };
}
