import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { x25519 } from "@noble/curves/ed25519";
import { toBase64Url } from "../accountSecret";
import {
  LinkClientError,
  type CreateLinkSessionInput,
  type LinkClient,
  type LinkStatusResult
} from "./client";
import { LinkDeviceScreen, wordsVisible, type LinkDeviceScreenProps } from "./LinkDeviceScreen";
import { LookForCode } from "./LookForCode";
import { PresentCode } from "./PresentCode";
import { QrCode } from "./qr";
import { pairInstructions, QR_REVEAL_WARNING } from "./pairing";
import {
  deriveLinkKeyV2,
  linkKeyConfirm,
  linkMatchPhraseV3,
  prepareLinkSecretV2,
  releaseLinkSecret
} from "./protocol";

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const ACCOUNT = new Uint8Array(32).fill(21);
type Row = { -readonly [K in keyof LinkStatusResult]: LinkStatusResult[K] };

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function button(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => text(node).includes(label));
}

function makeRelay() {
  const row: Row = {
    sessionId: SESSION_ID,
    status: "open",
    initiatorPub: new Uint8Array(32),
    joinerPub: null,
    nonce: null,
    ciphertext: null,
    pairVersion: 2,
    scannerMode: null,
    joinProof: null,
    keyConfirm: null,
    presenterConfirm: null,
    expiresAt: Date.now() + 120_000
  };
  let scannerSecret: Uint8Array | null = null;
  let scannerPub: Uint8Array | null = null;
  const relay = {
    row,
    creates: 0,
    createError: null as Error | null,
    expired: false,
    waiters: [] as (() => void)[],
    async createSession(input: CreateLinkSessionInput) {
      relay.creates += 1;
      if (relay.createError !== null) throw relay.createError;
      row.status = "open";
      row.initiatorPub = Uint8Array.from(input.initiatorPub);
      row.joinerPub = null;
      row.nonce = null;
      row.ciphertext = null;
      row.scannerMode = null;
      row.joinProof = null;
      row.keyConfirm = null;
      row.presenterConfirm = null;
      row.expiresAt = Date.now() + 120_000;
      return { sessionId: SESSION_ID, expiresAt: row.expiresAt, pairVersion: 2 };
    },
    async lookup() {
      throw new LinkClientError("not-found");
    },
    async join() {
      throw new LinkClientError("conflict");
    },
    async confirmPresenter(_sessionId: string, presenterConfirm: Uint8Array) {
      row.presenterConfirm = Uint8Array.from(presenterConfirm);
      relay.release();
    },
    async sendSecret() {
      throw new LinkClientError("conflict");
    },
    async waitForStatus(input: {
      until: (status: LinkStatusResult) => boolean;
      signal?: AbortSignal;
    }) {
      if (relay.expired) throw new LinkClientError("expired");
      if (input.signal?.aborted === true) throw new LinkClientError("aborted");
      if (input.until({ ...row })) return { ...row };
      return new Promise<LinkStatusResult>((resolve) =>
        relay.waiters.push(() => resolve({ ...row }))
      );
    },
    release() {
      for (const resolve of relay.waiters.splice(0)) resolve();
    },
    typedScanner() {
      const pair = x25519.utils.randomPrivateKey();
      const pub = x25519.getPublicKey(pair);
      const key = deriveLinkKeyV2({
        secret: pair,
        peerPublic: row.initiatorPub,
        sessionId: SESSION_ID,
        mode: "code"
      });
      scannerSecret = pair;
      scannerPub = pub;
      row.joinerPub = pub;
      row.scannerMode = "code";
      row.keyConfirm = linkKeyConfirm(key, SESSION_ID, row.initiatorPub, pub);
      row.status = "joined";
      relay.release();
    },
    sendTypedSecret() {
      const prepared = prepareLinkSecretV2({
        localSecret: scannerSecret as Uint8Array,
        peerPublic: row.initiatorPub,
        presenterPub: row.initiatorPub,
        scannerPub: scannerPub as Uint8Array,
        sessionId: SESSION_ID,
        accountSecret: ACCOUNT,
        mode: "code"
      });
      const sealed = releaseLinkSecret(prepared, ACCOUNT);
      row.nonce = sealed.nonce;
      row.ciphertext = sealed.ciphertext;
      row.status = "completed";
      relay.release();
    }
  };
  return relay;
}

function mount(overrides: Partial<LinkDeviceScreenProps> = {}, relay = makeRelay()) {
  const linked: Uint8Array[] = [];
  const cancelled: number[] = [];
  const props: LinkDeviceScreenProps = {
    client: relay as unknown as LinkClient,
    onLinked: (secret) => void linked.push(Uint8Array.from(secret)),
    onCancel: () => void cancelled.push(1),
    ...overrides
  };
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(<LinkDeviceScreen {...props} />);
  });
  return { root: tree as unknown as ReactTestRenderer, relay, linked, cancelled };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let micro = 0; micro < 24; micro += 1) await Promise.resolve();
  });
}

const mounted: ReactTestRenderer[] = [];
afterEach(() => mounted.splice(0).forEach((tree) => tree.unmount()));

test("the five-word gate needs the typed mode, a phrase, and a confirm step", () => {
  expect(wordsVisible("qr", "a b c d e", "verify")).toBe(false);
  expect(wordsVisible(null, "a b c d e", "storing")).toBe(false);
  expect(wordsVisible("code", null, "storing")).toBe(false);
  expect(wordsVisible("code", "a b c d e", "waiting")).toBe(false);
  expect(wordsVisible("code", "a b c d e", "verify")).toBe(true);
  expect(wordsVisible("code", "a b c d e", "storing")).toBe(true);
});

test("new device always shows one revealed QR and no mode switches", async () => {
  for (let pass = 0; pass < 2; pass += 1) {
    const { root } = mount();
    mounted.push(root);
    await flush();
    expect(root.root.findAllByType(QrCode)).toHaveLength(1);
    expect(root.root.findAllByType(LookForCode)).toHaveLength(0);
    const panel = root.root.findByType(PresentCode);
    expect(panel.props.revealed).toBe(true);
    expect(panel.props.role).toBe("new");
    expect(panel.props.canSwitch).toBe(false);
    expect(panel.props.switches).toEqual([]);
    expect(button(root, "Show QR code")).toBeUndefined();
    expect(button(root, "Show QR code instead")).toBeUndefined();
    expect(button(root, "Scan instead")).toBeUndefined();
    expect(button(root, "Type the code instead")).toBeUndefined();
    const body = text(root.root);
    expect(body).toContain(QR_REVEAL_WARNING);
    expect(body).toContain(pairInstructions({ role: "new", mode: "present" }).line);
    expect(body).not.toContain(pairInstructions({ role: "new", mode: "scan" }).line);
    expect(body).not.toContain(pairInstructions({ role: "new", mode: "type" }).line);
    expect(root.root.findAllByType("details")).toHaveLength(0);
    expect(body).not.toContain("Having trouble?");
    expect(body).not.toContain("Hide code");
  }
});

test("present auto-reveals, hides, and reveals again reusing the session", async () => {
  const { root, relay } = mount();
  mounted.push(root);
  await flush();
  expect(relay.creates).toBe(1);
  expect(root.root.findByType(PresentCode).props.revealed).toBe(true);
  const code = root.root.findByType(PresentCode).props.code as string;
  const formatted = `${code.slice(0, 3)} ${code.slice(3)}`;
  const qr = root.root.findByType(PresentCode).props.qrValue as string;
  expect(root.root.findAllByType(QrCode)).toHaveLength(1);
  expect(text(root.root)).toContain(formatted);
  expect(text(root.root)).toContain(QR_REVEAL_WARNING);
  expect(text(root.root)).not.toMatch(/New code in \d+s/);
  expect(text(root.root)).toMatch(/Expires in \d/);
  const aria = root.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) =>
      Object.entries(node.props)
        .filter(([key]) => key.startsWith("aria-"))
        .map(([, value]) => String(value))
    )
    .join(" ");
  expect(aria).not.toContain(SESSION_ID);
  expect(aria).not.toContain(qr);
  expect(aria).not.toContain(toBase64Url(ACCOUNT));
  expect(JSON.stringify(root.toJSON())).not.toContain(SESSION_ID);
  expect(text(root.root)).not.toContain(qr);
  act(() => root.root.findByType(PresentCode).props.onHide());
  expect(root.root.findAllByType(QrCode)).toHaveLength(0);
  expect(text(root.root)).not.toContain(formatted);
  expect(button(root, "Show QR code")).toBeDefined();
  expect(button(root, "Type the code instead")).toBeUndefined();
  await act(async () => button(root, "Show QR code")?.props.onClick());
  await flush();
  expect(relay.creates).toBe(1);
  expect(root.root.findAllByType(QrCode)).toHaveLength(1);
});

test("hiding the document hides the presenter panel until Show QR code is pressed", async () => {
  const fake = new EventTarget() as EventTarget & { visibilityState: string };
  fake.visibilityState = "visible";
  const previous = globalThis.document;
  globalThis.document = fake as unknown as Document;
  const { root, relay } = mount();
  mounted.push(root);
  try {
    await flush();
    expect(root.root.findAllByType(QrCode)).toHaveLength(1);
    act(() => {
      fake.visibilityState = "hidden";
      fake.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(root.root.findAllByType(QrCode)).toHaveLength(0);
    expect(button(root, "Show QR code")).toBeDefined();
    act(() => {
      fake.visibilityState = "visible";
      fake.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(root.root.findAllByType(QrCode)).toHaveLength(0);
    await act(async () => button(root, "Show QR code")?.props.onClick());
    await flush();
    expect(root.root.findAllByType(QrCode)).toHaveLength(1);
    expect(relay.creates).toBe(1);
  } finally {
    if (previous === undefined) delete (globalThis as { document?: Document }).document;
    else globalThis.document = previous;
  }
});

test("typed join shows five words and stores automatically when the secret arrives", async () => {
  const { root, relay, linked } = mount();
  mounted.push(root);
  await flush();
  await act(async () => relay.typedScanner());
  await flush();
  expect(linked).toHaveLength(0);
  expect(root.root.findAllByType(PresentCode)).toHaveLength(0);
  expect(text(root.root)).toContain("Do these words match?");
  const value = text(root.root.findByProps({ "data-testid": "m1-link-words" }));
  expect(value.split(" ")).toHaveLength(5);
  expect(value).toBe(
    linkMatchPhraseV3(relay.row.initiatorPub, relay.row.joinerPub as Uint8Array, SESSION_ID)
  );
  expect(button(root, "They match")).toBeUndefined();
  await act(async () => relay.sendTypedSecret());
  await flush();
  expect(button(root, "They match")).toBeUndefined();
  expect(linked).toHaveLength(1);
  expect(linked[0]).toEqual(ACCOUNT);
  expect(text(root.root)).toContain("You're in. Your threads will appear in a moment.");
  expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
});

test("They don't match cancels without storing", async () => {
  const { root, relay, linked, cancelled } = mount();
  mounted.push(root);
  await flush();
  await act(async () => relay.typedScanner());
  await flush();
  expect(text(root.root)).toContain("Do these words match?");
  expect(linked).toHaveLength(0);
  act(() => button(root, "They don't match")?.props.onClick());
  expect(linked).toHaveLength(0);
  expect(cancelled).toHaveLength(1);
});

test("typed path shows exists and generic onLinked rejections", async () => {
  const exists = mount({
    onLinked: async () => {
      throw Object.assign(new Error("exists"), { code: "exists" });
    }
  });
  mounted.push(exists.root);
  await flush();
  await act(async () => exists.relay.typedScanner());
  await flush();
  await act(async () => exists.relay.sendTypedSecret());
  await flush();
  expect(text(exists.root.root)).toContain(
    "This device is already set up for your account. Reload the page to continue."
  );
  expect(button(exists.root, "They match")).toBeUndefined();

  const generic = mount({
    onLinked: async () => {
      throw new Error("storage unavailable");
    }
  });
  mounted.push(generic.root);
  await flush();
  await act(async () => generic.relay.typedScanner());
  await flush();
  await act(async () => generic.relay.sendTypedSecret());
  await flush();
  expect(text(generic.root.root)).toContain("This device couldn't finish the link. Try again.");
  expect(text(generic.root.root)).not.toContain("You're in.");
});

test("create failure, expiry, and cancel store nothing", async () => {
  const failedRelay = makeRelay();
  failedRelay.createError = new LinkClientError("unavailable");
  const failed = mount({}, failedRelay);
  mounted.push(failed.root);
  await flush();
  expect(text(failed.root.root)).toContain("We couldn't create a link code. Try again.");
  expect(failed.linked).toHaveLength(0);

  const expired = mount();
  mounted.push(expired.root);
  await flush();
  act(() => {
    expired.relay.expired = true;
    expired.relay.release();
  });
  await flush();
  expect(text(expired.root.root)).toContain("That code expired.");
  expect(expired.linked).toHaveLength(0);

  const cancelled = mount();
  mounted.push(cancelled.root);
  await flush();
  act(() => button(cancelled.root, "Cancel")?.props.onClick());
  expect(cancelled.cancelled).toHaveLength(1);
  expect(cancelled.linked).toHaveLength(0);
});

test("no twelve-word path, no Having trouble, and no scan or type code path", async () => {
  const { root } = mount();
  mounted.push(root);
  await flush();
  const body = text(root.root);
  expect(body).toContain("Link this device");
  for (const legacy of [
    "twelve words",
    "Compare all twelve",
    "Does your current device show these words?",
    "Match phrase"
  ]) {
    expect(body).not.toContain(legacy);
  }
  expect(body).not.toContain("Having trouble?");
  expect(JSON.stringify(root.toJSON())).not.toContain("data-link-payload");
  const source = readFileSync(new URL("./LinkDeviceScreen.tsx", import.meta.url), "utf8");
  expect(source).not.toContain("scanCapable?:");
  expect(source).not.toContain("isScanCapableDevice");
  expect(source).not.toContain("LookForCode");
  expect(source).not.toContain("This screen never scans");
});

test("expired offers Try again, recovery key, and Cancel", async () => {
  const { root, relay } = mount({ onUseRecoveryKey: () => {} });
  mounted.push(root);
  await flush();
  act(() => {
    relay.expired = true;
    relay.release();
  });
  await flush();
  expect(text(root.root)).toContain("That code expired.");
  expect(button(root, "Try again")).toBeDefined();
  expect(button(root, "Use recovery key")).toBeDefined();
  expect(button(root, "Cancel")).toBeDefined();
});
