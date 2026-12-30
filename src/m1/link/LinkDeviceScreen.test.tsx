import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { x25519 } from "@noble/curves/ed25519";
import { toBase64Url } from "../accountSecret";
import {
  LinkClientError,
  type JoinLinkSessionInput,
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
  encodeLinkQrV2,
  linkMatchPhraseV3,
  linkPresenterConfirm,
  prepareLinkSecretV2,
  releaseLinkSecret
} from "./protocol";

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const ACCOUNT = new Uint8Array(32).fill(21);
const PRESENTER_SECRET = new Uint8Array(32).fill(41);
const PRESENTER_PUB = x25519.getPublicKey(PRESENTER_SECRET);
const TOKEN = new Uint8Array(16).fill(7);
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
    initiatorPub: PRESENTER_PUB,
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
  const relay = {
    row,
    creates: 0,
    joins: [] as JoinLinkSessionInput[],
    lookupError: null as Error | null,
    expired: false,
    holdSecret: false,
    waiters: [] as (() => void)[],
    async createSession() {
      relay.creates += 1;
      return { sessionId: SESSION_ID, expiresAt: row.expiresAt, pairVersion: 2 };
    },
    async lookup(code: string) {
      if (relay.lookupError !== null) throw relay.lookupError;
      if (code.length !== 6) throw new LinkClientError("not-found");
      return {
        sessionId: SESSION_ID,
        initiatorPub: PRESENTER_PUB,
        expiresAt: row.expiresAt,
        pairVersion: 2
      };
    },
    async join(_sessionId: string, scannerPub: Uint8Array, input?: JoinLinkSessionInput) {
      relay.joins.push(input as JoinLinkSessionInput);
      row.joinerPub = Uint8Array.from(scannerPub);
      row.scannerMode = input?.mode ?? null;
      row.joinProof = input !== undefined && "proof" in input ? input.proof : null;
      row.keyConfirm = input?.keyConfirm ?? null;
      row.status = "joined";
      const mode = input?.mode ?? "code";
      const token = mode === "qr" ? TOKEN : undefined;
      const key = deriveLinkKeyV2({
        secret: PRESENTER_SECRET,
        peerPublic: scannerPub,
        sessionId: SESSION_ID,
        mode,
        ...(token === undefined ? {} : { token })
      });
      row.presenterConfirm = linkPresenterConfirm(key, SESSION_ID, PRESENTER_PUB, scannerPub);
      if (!relay.holdSecret) relay.send();
    },
    send() {
      const scannerPub = row.joinerPub as Uint8Array;
      const mode = row.scannerMode ?? "code";
      const token = mode === "qr" ? TOKEN : undefined;
      const prepared = prepareLinkSecretV2({
        localSecret: PRESENTER_SECRET,
        peerPublic: scannerPub,
        presenterPub: PRESENTER_PUB,
        scannerPub,
        sessionId: SESSION_ID,
        accountSecret: ACCOUNT,
        mode,
        ...(token === undefined ? {} : { token })
      });
      const sealed = releaseLinkSecret(prepared, ACCOUNT);
      row.nonce = sealed.nonce;
      row.ciphertext = sealed.ciphertext;
      relay.release();
    },
    async confirmPresenter() {},
    async sendSecret() {},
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
    scanCapable: false,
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

async function typeCode(root: ReactTestRenderer, code = "123456"): Promise<void> {
  act(() => button(root, "Type the code instead")?.props.onClick());
  await flush();
  await act(async () => {
    await root.root.findByType(LookForCode).props.onCode(code);
  });
  await flush();
}

test("the five-word gate needs the typed mode, a phrase, and a confirm step", () => {
  expect(wordsVisible("qr", "a b c d e", "verify")).toBe(false);
  expect(wordsVisible(null, "a b c d e", "storing")).toBe(false);
  expect(wordsVisible("code", null, "storing")).toBe(false);
  expect(wordsVisible("code", "a b c d e", "waiting")).toBe(false);
  expect(wordsVisible("code", "a b c d e", "verify")).toBe(true);
  expect(wordsVisible("code", "a b c d e", "storing")).toBe(true);
});

test("a computer shows the QR directly; a phone looks", async () => {
  const present = mount({ scanCapable: false });
  mounted.push(present.root);
  await flush();
  expect(present.root.root.findAllByType(QrCode)).toHaveLength(1);
  expect(present.root.root.findByType(PresentCode).props.revealed).toBe(true);
  expect(button(present.root, "Show QR code")).toBeUndefined();
  const body = text(present.root.root);
  expect(body).toContain(QR_REVEAL_WARNING);
  expect(body).toContain(pairInstructions({ role: "new", mode: "present" }).line);
  expect(present.root.root.findAllByType("details")).toHaveLength(0);
  expect(body).not.toContain("Having trouble?");
  expect(body).not.toContain("Hide code");

  const scan = mount({ scanCapable: true });
  mounted.push(scan.root);
  await flush();
  expect(scan.root.root.findByType(LookForCode).props.scan).toBe(true);
  const scanButtons = scan.root.root.findAllByType("button").map((node) => text(node));
  expect(scanButtons).toContain("Show QR code instead");
  expect(scanButtons).not.toContain("Show QR code");
});

test("present auto-reveals, hides, and reveals again reusing the session", async () => {
  const { root, relay } = mount({ scanCapable: false });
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
  act(() => root.root.findByType(PresentCode).props.onHide());
  expect(root.root.findAllByType(QrCode)).toHaveLength(0);
  expect(text(root.root)).not.toContain(formatted);
  expect(button(root, "Show QR code")).toBeDefined();
  await act(async () => button(root, "Show QR code")?.props.onClick());
  await flush();
  expect(relay.creates).toBe(1);
  expect(root.root.findAllByType(QrCode)).toHaveLength(1);
});

test("scanning joins as the guest, stores once, and shows no words", async () => {
  const { root, relay, linked } = mount({ scanCapable: true });
  mounted.push(root);
  await flush();
  const payload = encodeLinkQrV2(SESSION_ID, PRESENTER_PUB, TOKEN);
  relay.holdSecret = true;
  await act(async () => {
    await root.root.findByType(LookForCode).props.onScan(payload);
  });
  await flush();
  expect(relay.joins).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
  expect(linked).toHaveLength(0);
  act(() => relay.send());
  await flush();
  expect(linked).toHaveLength(1);
  expect(linked[0]).toEqual(ACCOUNT);
  expect(text(root.root)).toContain("You're in. Your threads will appear in a moment.");
  expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
});

test("typing shows five words and waits for the keep button", async () => {
  const { root, relay, linked } = mount({ scanCapable: false });
  mounted.push(root);
  await flush();
  act(() => button(root, "Type the code instead")?.props.onClick());
  await flush();
  const look = root.root.findByType(LookForCode);
  expect(look.props.scan).toBe(false);
  await act(async () => {
    await look.props.onCode("123456");
  });
  await flush();
  expect(linked).toHaveLength(0);
  // The words check replaces the look/type panel entirely.
  expect(root.root.findAllByType(PresentCode)).toHaveLength(0);
  expect(root.root.findAllByType(LookForCode)).toHaveLength(0);
  expect(text(root.root)).toContain("Do these words match?");
  const value = text(root.root.findByProps({ "data-testid": "m1-link-words" }));
  expect(value.split(" ")).toHaveLength(5);
  expect(value).toBe(
    linkMatchPhraseV3(PRESENTER_PUB, relay.row.joinerPub as Uint8Array, SESSION_ID)
  );
  const keep = button(root, "They match");
  act(() => {
    keep?.props.onClick();
    keep?.props.onClick();
  });
  await flush();
  expect(linked).toHaveLength(1);
});

test("They don't match cancels without storing", async () => {
  const { root, linked, cancelled } = mount({ scanCapable: false });
  mounted.push(root);
  await flush();
  await typeCode(root);
  expect(text(root.root)).toContain("Do these words match?");
  expect(button(root, "They match")).toBeDefined();
  expect(linked).toHaveLength(0);
  act(() => button(root, "They don't match")?.props.onClick());
  expect(linked).toHaveLength(0);
  expect(cancelled).toHaveLength(1);
});

test("typed path shows exists and generic onLinked rejections", async () => {
  const exists = mount({
    scanCapable: false,
    onLinked: async () => {
      throw Object.assign(new Error("exists"), { code: "exists" });
    }
  });
  mounted.push(exists.root);
  await flush();
  await typeCode(exists.root);
  act(() => button(exists.root, "They match")?.props.onClick());
  await flush();
  expect(text(exists.root.root)).toContain(
    "This device is already set up for your account. Reload the page to continue."
  );
  expect(button(exists.root, "They match")).toBeUndefined();

  const generic = mount({
    scanCapable: false,
    onLinked: async () => {
      throw new Error("storage unavailable");
    }
  });
  mounted.push(generic.root);
  await flush();
  await typeCode(generic.root);
  act(() => button(generic.root, "They match")?.props.onClick());
  await flush();
  expect(text(generic.root.root)).toContain("This device couldn't finish the link. Try again.");
  expect(text(generic.root.root)).not.toContain("You're in.");
});

test("not-found, expired, and cancel store nothing", async () => {
  const missing = mount({ scanCapable: false });
  mounted.push(missing.root);
  await flush();
  act(() => button(missing.root, "Type the code instead")?.props.onClick());
  await flush();
  missing.relay.lookupError = new LinkClientError("not-found");
  await act(async () => {
    await missing.root.root.findByType(LookForCode).props.onCode("123456");
  });
  await flush();
  expect(text(missing.root.root)).toContain("That code didn't work. Check it and try again.");
  expect(missing.linked).toHaveLength(0);

  const expired = mount({ scanCapable: false });
  mounted.push(expired.root);
  await flush();
  act(() => {
    expired.relay.expired = true;
    expired.relay.release();
  });
  await flush();
  expect(text(expired.root.root)).toContain("That code expired.");
  expect(expired.linked).toHaveLength(0);

  const cancelled = mount({ scanCapable: false });
  mounted.push(cancelled.root);
  await flush();
  act(() => button(cancelled.root, "Cancel")?.props.onClick());
  expect(cancelled.cancelled).toHaveLength(1);
  expect(cancelled.linked).toHaveLength(0);
});

test("no twelve-word path and no Having trouble help", async () => {
  const { root } = mount({ scanCapable: false });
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
  expect(source).not.toContain("This screen never scans");
  expect(source.toLowerCase()).toContain("show or look");
});

test("scan and type copy come from pairInstructions", async () => {
  const scan = mount({ scanCapable: true });
  mounted.push(scan.root);
  await flush();
  expect(text(scan.root.root)).toContain(pairInstructions({ role: "new", mode: "scan" }).line);

  const type = mount({ scanCapable: false });
  mounted.push(type.root);
  await flush();
  act(() => button(type.root, "Type the code instead")?.props.onClick());
  await flush();
  const body = text(type.root.root);
  expect(body).toContain(pairInstructions({ role: "new", mode: "type" }).line);
});

test("switches are buttons and disappear after a join; no secrets leak", async () => {
  const present = mount({ scanCapable: false });
  mounted.push(present.root);
  await flush();
  expect(button(present.root, "Type the code instead")?.type).toBe("button");
  expect(button(present.root, "Hide code")).toBeUndefined();
  const qr = present.root.root.findByType(PresentCode).props.qrValue as string;
  expect(JSON.stringify(present.root.toJSON())).not.toContain(SESSION_ID);
  expect(text(present.root.root)).not.toContain(qr);

  const scan = mount({ scanCapable: true });
  mounted.push(scan.root);
  await flush();
  expect(button(scan.root, "Show QR code instead")).toBeDefined();
  const payload = encodeLinkQrV2(SESSION_ID, PRESENTER_PUB, TOKEN);
  await act(async () => {
    await scan.root.root.findByType(LookForCode).props.onScan(payload);
  });
  await flush();
  expect(button(scan.root, "Show QR code instead")).toBeUndefined();
});

test("expired offers Try again, recovery key, and Cancel", async () => {
  const { root, relay } = mount({ scanCapable: false, onUseRecoveryKey: () => {} });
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
