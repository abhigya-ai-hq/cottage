import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { x25519 } from "@noble/curves/ed25519";
import { AddDeviceScreen } from "./AddDeviceScreen";
import {
  LinkClientError,
  type JoinLinkSessionInput,
  type LinkClient,
  type LinkStatusResult
} from "./client";
import { LookForCode } from "./LookForCode";
import { PresentCode } from "./PresentCode";
import { pairInstructions, QR_REVEAL_WARNING } from "./pairing";
import {
  decodeLinkQrV2,
  deriveLinkKeyV2,
  encodeLinkQrV2,
  linkJoinProof,
  linkKeyConfirm,
  linkMatchPhraseV3,
  linkPresenterConfirm,
  type LinkMode
} from "./protocol";

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const ACCOUNT_SECRET = new Uint8Array(32).fill(9);
const PRESENTER_SECRET = new Uint8Array(32).fill(41);
const PRESENTER_PUB = x25519.getPublicKey(PRESENTER_SECRET);
const TOKEN = new Uint8Array(16).fill(7);
type Row = { -readonly [K in keyof LinkStatusResult]: LinkStatusResult[K] };

interface SentSecret {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

class FakeRelay implements LinkClient {
  readonly sessionId = SESSION_ID;
  readonly row: Row = {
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
  creates = 0;
  lookups: string[] = [];
  joins: { sessionId: string; scannerPub: Uint8Array; input?: JoinLinkSessionInput }[] = [];
  sends: SentSecret[] = [];
  holdPresenterConfirm = false;
  corruptPresenterConfirm = false;
  nullScannerMode = false;
  sendGate: Promise<void> | null = null;
  expired = false;
  versionOverride: 1 | null = null;
  private waiters: (() => void)[] = [];
  private releaseConfirm: (() => void) | null = null;

  async createSession(input: { initiatorPub: Uint8Array; code: string }) {
    this.creates += 1;
    this.row.initiatorPub = Uint8Array.from(input.initiatorPub);
    this.row.expiresAt = Date.now() + 120_000;
    return { sessionId: SESSION_ID, expiresAt: this.row.expiresAt, pairVersion: 2 as const };
  }

  async lookup(code: string) {
    this.lookups.push(code);
    if (code.length !== 6) throw new LinkClientError("not-found");
    return {
      sessionId: SESSION_ID,
      initiatorPub: PRESENTER_PUB,
      expiresAt: this.row.expiresAt,
      pairVersion: this.versionOverride ?? (2 as const)
    };
  }

  qrPayload(): string {
    return encodeLinkQrV2(SESSION_ID, PRESENTER_PUB, TOKEN);
  }

  async join(_sessionId: string, scannerPub: Uint8Array, input?: JoinLinkSessionInput) {
    this.joins.push({ sessionId: _sessionId, scannerPub: Uint8Array.from(scannerPub), input });
    this.row.joinerPub = Uint8Array.from(scannerPub);
    this.row.scannerMode = this.nullScannerMode ? null : (input?.mode ?? null);
    this.row.joinProof = input !== undefined && "proof" in input ? input.proof : null;
    this.row.keyConfirm = input?.keyConfirm ?? null;
    this.row.status = "joined";
    const mode: LinkMode = input?.mode ?? "code";
    const key = deriveLinkKeyV2({
      secret: PRESENTER_SECRET,
      peerPublic: scannerPub,
      sessionId: SESSION_ID,
      mode,
      ...(mode === "qr" ? { token: TOKEN } : {})
    });
    if (!this.holdPresenterConfirm) {
      this.row.presenterConfirm = linkPresenterConfirm(key, SESSION_ID, PRESENTER_PUB, scannerPub);
    }
    this.publish();
  }

  async confirmPresenter(_sessionId: string, presenterConfirm: Uint8Array): Promise<void> {
    if (this.holdPresenterConfirm) {
      await new Promise<void>((resolve) => {
        this.releaseConfirm = resolve;
      });
    }
    this.row.presenterConfirm = Uint8Array.from(presenterConfirm);
    this.publish();
  }

  releasePresenterConfirmation(): void {
    this.releaseConfirm?.();
    this.releaseConfirm = null;
  }

  async sendSecret(_sessionId: string, nonce: Uint8Array, ciphertext: Uint8Array): Promise<void> {
    if (this.sendGate !== null) await this.sendGate;
    this.sends.push({ nonce: Uint8Array.from(nonce), ciphertext: Uint8Array.from(ciphertext) });
    this.row.nonce = Uint8Array.from(nonce);
    this.row.ciphertext = Uint8Array.from(ciphertext);
    this.row.status = "completed";
    this.publish();
  }

  async getStatus(sessionId: string): Promise<LinkStatusResult> {
    if (sessionId !== SESSION_ID) throw new LinkClientError("not-found");
    return this.snapshot();
  }

  async waitForStatus(input: {
    sessionId: string;
    until: (status: LinkStatusResult) => boolean;
    signal?: AbortSignal;
  }): Promise<LinkStatusResult> {
    if (this.expired) throw new LinkClientError("expired");
    if (input.signal?.aborted === true) throw new LinkClientError("aborted");
    if (input.sessionId !== SESSION_ID) throw new LinkClientError("not-found");
    const current = this.snapshot();
    if (input.until(current)) return current;
    return new Promise((resolve) => this.waiters.push(() => resolve(this.snapshot())));
  }

  /** Simulate the new device joining the host's presented session. */
  peerJoin(mode: LinkMode, options: { token?: Uint8Array; badKeyConfirm?: boolean } = {}): void {
    const secret = new Uint8Array(32).fill(51);
    const pub = x25519.getPublicKey(secret);
    const token = mode === "qr" ? options.token : undefined;
    const key = deriveLinkKeyV2({
      secret,
      peerPublic: this.row.initiatorPub,
      sessionId: SESSION_ID,
      mode,
      ...(token === undefined ? {} : { token })
    });
    this.row.joinerPub = pub;
    this.row.scannerMode = mode;
    this.row.joinProof = token === undefined ? null : linkJoinProof(token, SESSION_ID, pub);
    this.row.keyConfirm =
      options.badKeyConfirm === true
        ? new Uint8Array(32).fill(1)
        : linkKeyConfirm(key, SESSION_ID, this.row.initiatorPub, pub);
    this.row.status = "joined";
    this.publish();
  }

  expire(): void {
    this.expired = true;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private snapshot(): LinkStatusResult {
    return {
      ...this.row,
      initiatorPub: Uint8Array.from(this.row.initiatorPub),
      joinerPub: this.row.joinerPub === null ? null : Uint8Array.from(this.row.joinerPub),
      nonce: this.row.nonce === null ? null : Uint8Array.from(this.row.nonce),
      ciphertext: this.row.ciphertext === null ? null : Uint8Array.from(this.row.ciphertext),
      joinProof: this.row.joinProof === null ? null : Uint8Array.from(this.row.joinProof),
      keyConfirm: this.row.keyConfirm === null ? null : Uint8Array.from(this.row.keyConfirm),
      presenterConfirm:
        this.row.presenterConfirm === null
          ? null
          : this.corruptPresenterConfirm
            ? new Uint8Array(32).fill(1)
            : Uint8Array.from(this.row.presenterConfirm),
      pairVersion: this.versionOverride ?? 2
    };
  }

  private publish(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

async function flush(milliseconds = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join(" ");
}

function buttonContaining(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).includes(label));
}

const mounted: ReactTestRenderer[] = [];
afterEach(() => mounted.splice(0).forEach((root) => root.unmount()));

async function render(
  props: Partial<React.ComponentProps<typeof AddDeviceScreen>> = {},
  relay = new FakeRelay()
): Promise<{ root: ReactTestRenderer; relay: FakeRelay }> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <AddDeviceScreen
        accountSecret={ACCOUNT_SECRET}
        client={relay}
        onClose={() => {}}
        scanCapable={false}
        {...props}
      />,
      { createNodeMock: () => null }
    );
  });
  await flush();
  mounted.push(root);
  return { root, relay };
}

async function reveal(root: ReactTestRenderer): Promise<void> {
  void root;
  await flush();
}

async function switchToType(root: ReactTestRenderer): Promise<void> {
  act(() => {
    buttonContaining(root, "Type the code instead")?.props.onClick();
  });
  await flush();
}

async function submitCode(root: ReactTestRenderer, digits = "123456"): Promise<void> {
  await act(async () => {
    await root.root.findByType(LookForCode).props.onCode(digits);
  });
  await flush();
}

async function reachSent(root: ReactTestRenderer, relay: FakeRelay): Promise<void> {
  await reveal(root);
  await act(async () => {
    relay.peerJoin("code");
  });
  await flush(30);
  await act(async () => {
    buttonContaining(root, "They match")?.props.onClick();
  });
  await flush(50);
}

describe("AddDeviceScreen defaults", () => {
  test("a laptop shows the QR directly; a phone scans", async () => {
    const present = await render({ scanCapable: false });
    expect(present.root.root.findAllByType(PresentCode)[0]!.props.revealed).toBe(true);
    expect(text(present.root.root)).toMatch(/\b\d{3} \d{3}\b/);
    expect(text(present.root.root)).toContain(QR_REVEAL_WARNING);
    expect(buttonContaining(present.root, "Show QR code")).toBeUndefined();
    expect(text(present.root.root)).not.toContain("Hide code");

    const scan = await render({ scanCapable: true });
    expect(scan.root.root.findByType(LookForCode).props.scan).toBe(true);
    const scanButtons = scan.root.root.findAllByType("button").map((node) => text(node));
    expect(scanButtons).toContain("Show QR code instead");
    expect(scanButtons).not.toContain("Show QR code");

    const byDeviceClass = await render({ scanCapable: undefined });
    expect(byDeviceClass.root.root.findAllByType(PresentCode).length).toBeGreaterThan(0);
  });

  test("present auto-reveals, hides, and reveals again reusing the session", async () => {
    const { root, relay } = await render({ scanCapable: false });
    await reveal(root);
    expect(relay.creates).toBe(1);
    const code = root.root.findByType(PresentCode).props.code as string;
    const formatted = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(text(root.root)).toContain(formatted);
    expect(text(root.root)).toContain(QR_REVEAL_WARNING);
    expect(text(root.root)).not.toMatch(/New code in\s+30\s*s/);
    expect(text(root.root)).toMatch(/Expires in \d/);
    act(() => root.root.findByType(PresentCode).props.onHide());
    expect(text(root.root)).not.toContain(formatted);
    expect(buttonContaining(root, "Show QR code")).toBeDefined();
    await act(async () => {
      buttonContaining(root, "Show QR code")?.props.onClick();
    });
    await flush();
    expect(relay.creates).toBe(1);
    expect(text(root.root)).toContain(formatted);
  });
});

describe("AddDeviceScreen host paths", () => {
  test("a QR joiner confirms, sends automatically, and shows no words", async () => {
    const { root, relay } = await render({ scanCapable: false });
    await reveal(root);
    const qr = root.root.findByType(PresentCode).props.qrValue as string;
    const decoded = decodeLinkQrV2(qr);
    expect(decoded).not.toBeNull();
    await act(async () => {
      relay.peerJoin("qr", { token: decoded!.token });
    });
    await flush(80);
    expect(relay.sends).toHaveLength(1);
    expect(text(root.root)).toContain("Linked.");
    expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
  });

  test("scanning a presenter QR verifies and sends automatically with no words", async () => {
    const { root, relay } = await render({ scanCapable: true });
    await act(async () => {
      await root.root.findByType(LookForCode).props.onScan(relay.qrPayload());
    });
    await flush(80);
    expect(relay.joins).toHaveLength(1);
    expect(relay.sends).toHaveLength(1);
    expect(text(root.root)).toContain("Linked.");
    expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
  });

  test("the typed path shows five words and waits for the send click", async () => {
    const { root, relay } = await render({ scanCapable: false });
    await switchToType(root);
    await submitCode(root);
    expect(relay.joins).toHaveLength(1);
    expect(relay.sends).toHaveLength(0);
    const words = text(root.root.findByProps({ "data-testid": "m1-link-words" }));
    expect(words.split(" ")).toHaveLength(5);
    expect(words).toBe(linkMatchPhraseV3(PRESENTER_PUB, relay.joins[0]!.scannerPub, SESSION_ID));
    const send = buttonContaining(root, "They match");
    act(() => {
      send?.props.onClick();
      send?.props.onClick();
    });
    await flush(50);
    expect(relay.sends).toHaveLength(1);
    expect(text(root.root)).toContain("Linked.");
    expect(text(root.root.findByProps({ "data-testid": "m1-link-words" }))).toBe(words);
  });

  test("fails closed on a bad key confirmation, a v1 session, and expiry", async () => {
    const presenter = await render({ scanCapable: false });
    await reveal(presenter.root);
    const decoded = decodeLinkQrV2(
      presenter.root.root.findByType(PresentCode).props.qrValue as string
    );
    await act(async () => {
      presenter.relay.peerJoin("qr", {
        token: decoded!.token,
        badKeyConfirm: true
      });
    });
    await flush(40);
    expect(text(presenter.root.root)).toContain("We couldn't confirm the link. Start again.");
    expect(presenter.relay.sends).toHaveLength(0);

    const legacy = await render({ scanCapable: false });
    legacy.relay.versionOverride = 1;
    await switchToType(legacy.root);
    await submitCode(legacy.root);
    expect(text(legacy.root.root)).toContain("Update Cottage on both devices to link them.");
    expect(legacy.relay.sends).toHaveLength(0);

    const expired = await render({ scanCapable: false });
    await reveal(expired.root);
    act(() => expired.relay.expire());
    await flush(40);
    expect(text(expired.root.root)).toContain(
      "That code expired."
    );
    expect(expired.relay.sends).toHaveLength(0);

    const mismatched = await render({ scanCapable: true });
    mismatched.relay.corruptPresenterConfirm = true;
    await act(async () => {
      await mismatched.root.root.findByType(LookForCode).props.onScan(mismatched.relay.qrPayload());
    });
    await flush(40);
    expect(text(mismatched.root.root)).toContain("We couldn't confirm the link. Start again.");
    expect(mismatched.relay.sends).toHaveLength(0);

    const noMode = await render({ scanCapable: true });
    noMode.relay.nullScannerMode = true;
    await act(async () => {
      await noMode.root.root.findByType(LookForCode).props.onScan(noMode.relay.qrPayload());
    });
    await flush(40);
    expect(text(noMode.root.root)).toContain("Update Cottage on both devices to link them.");
    expect(noMode.relay.sends).toHaveLength(0);
  });

  test("a click before the presenter confirmation does not poison the send", async () => {
    const { root, relay } = await render({ scanCapable: false });
    await reveal(root);
    relay.holdPresenterConfirm = true;
    await act(async () => {
      relay.peerJoin("code");
    });
    await flush(30);
    expect(buttonContaining(root, "They match")).toBeUndefined();
    expect(root.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(0);
    expect(relay.sends).toHaveLength(0);

    act(() => relay.releasePresenterConfirmation());
    await flush(30);
    expect(text(root.root)).toContain("Do these words match?");
    const send = buttonContaining(root, "They match");
    expect(send).toBeDefined();
    act(() => {
      send?.props.onClick();
      send?.props.onClick();
    });
    await flush(50);
    expect(relay.sends).toHaveLength(1);
  });

  test("Escape and Cancel are inert while the secret is in flight", async () => {
    const closed: number[] = [];
    const { root, relay } = await render({
      scanCapable: false,
      onClose: () => void closed.push(1)
    });
    await reveal(root);
    await act(async () => {
      relay.peerJoin("code");
    });
    await flush(30);
    let release: (() => void) | null = null;
    relay.sendGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    act(() => {
      buttonContaining(root, "They match")?.props.onClick();
    });
    await flush(10);
    expect(text(root.root)).toContain("Sending your threads…");
    act(() => {
      root.root.findByProps({ "data-testid": "m1-add-device" }).props.onKeyDown({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {}
      });
    });
    expect(closed).toHaveLength(0);
    act(() => release?.());
    await flush(50);
    expect(closed).toHaveLength(0);
    expect(text(root.root)).toContain("Linked.");
  });
});

describe("AddDeviceScreen close paths", () => {
  test("Back, Escape, and the expired card close without sending", async () => {
    const closed: number[] = [];
    const back = await render({ scanCapable: false, onClose: () => void closed.push(1) });
    act(() => buttonContaining(back.root, "Cancel")?.props.onClick());
    expect(closed).toHaveLength(1);
    expect(back.relay.sends).toHaveLength(0);

    const escape = await render({ scanCapable: false, onClose: () => void closed.push(1) });
    act(() => {
      escape.root.root.findByProps({ "data-testid": "m1-add-device" }).props.onKeyDown({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {}
      });
    });
    expect(closed).toHaveLength(2);
    expect(escape.relay.sends).toHaveLength(0);

    const expired = await render({ scanCapable: false, onClose: () => void closed.push(1) });
    await reveal(expired.root);
    act(() => expired.relay.expire());
    await flush(30);
    act(() => buttonContaining(expired.root, "Cancel")?.props.onClick());
    expect(closed).toHaveLength(3);
    expect(expired.relay.sends).toHaveLength(0);
  });
});

describe("AddDeviceScreen focus contract", () => {
  test("traps Tab, locks the body, and Escape after joining never sends", async () => {
    const listeners = new Set<(event: { key: string; preventDefault(): void }) => void>();
    const previousDocument = (globalThis as { document?: unknown }).document;
    const previousHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    (globalThis as { HTMLElement?: unknown }).HTMLElement = class {};
    const fakeDocument = {
      activeElement: null as unknown,
      body: { style: { overflow: "" } },
      addEventListener(
        _type: string,
        listener: (event: { key: string; preventDefault(): void }) => void
      ) {
        listeners.add(listener);
      },
      removeEventListener(
        _type: string,
        listener: (event: { key: string; preventDefault(): void }) => void
      ) {
        listeners.delete(listener);
      }
    };
    (globalThis as { document?: unknown }).document = fakeDocument;

    const focused: string[] = [];
    const first = {
      getAttribute: () => null,
      hasAttribute: () => false,
      getClientRects: () => [1],
      focus: () => focused.push("first")
    };
    const last = {
      getAttribute: () => null,
      hasAttribute: () => false,
      getClientRects: () => [1],
      focus: () => focused.push("last")
    };
    const sectionNode = {
      focus: () => {},
      contains: (node: unknown) => node === first || node === last,
      querySelectorAll: () => [first, last]
    };
    const closed: number[] = [];
    const relay = new FakeRelay();
    let root!: ReactTestRenderer;
    try {
      await act(async () => {
        root = create(
          <AddDeviceScreen
            accountSecret={ACCOUNT_SECRET}
            client={relay}
            onClose={() => void closed.push(1)}
            scanCapable={false}
          />,
          {
            createNodeMock: (element) =>
              element.props["data-testid"] === "m1-add-device" ? sectionNode : null
          }
        );
      });
      await flush();
      expect(fakeDocument.body.style.overflow).toBe("hidden");

      await reveal(root);
      await act(async () => {
        relay.peerJoin("code");
      });
      await flush(30);
      expect(text(root.root)).toContain("Do these words match?");

      fakeDocument.activeElement = last;
      act(() => {
        root.root.findByProps({ "data-testid": "m1-add-device" }).props.onKeyDown({
          key: "Tab",
          shiftKey: false,
          preventDefault() {},
          stopPropagation() {}
        });
      });
      expect(focused).toEqual(["first"]);

      act(() => {
        for (const listener of [...listeners]) {
          listener({ key: "Escape", preventDefault() {} });
        }
      });
      expect(closed).toEqual([1]);
      expect(relay.sends).toHaveLength(0);

      act(() => root.unmount());
      expect(fakeDocument.body.style.overflow).toBe("");
    } finally {
      if (previousDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = previousDocument;
      }
      if (previousHTMLElement === undefined) {
        delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
      } else {
        (globalThis as { HTMLElement?: unknown }).HTMLElement = previousHTMLElement;
      }
    }
  });
});

describe("AddDeviceScreen device list", () => {
  test("This wasn't me revokes only the new device credential", async () => {
    const revoked: string[] = [];
    const relay = new FakeRelay();
    const base = {
      accountSecret: ACCOUNT_SECRET,
      client: relay,
      localDeviceId: "current-device",
      onRevokeDevice: (deviceId: string) => {
        revoked.push(deviceId);
        return true;
      },
      onClose: () => {},
      scanCapable: false
    };
    const { root } = await render({ ...base, devices: [], devicesReady: true });
    await reachSent(root, relay);
    await act(async () => {
      root.update(<AddDeviceScreen {...base} devices={["new-device"]} devicesReady={true} />);
    });
    await flush();
    const revoke = buttonContaining(root, "This wasn't me");
    expect(revoke).toBeDefined();
    await act(async () => {
      revoke!.props.onClick();
    });
    await flush();
    expect(revoked).toEqual(["new-device"]);
    expect(text(root.root)).toContain("Removed. It's signed out, but it keeps threads it already has.");
  });

  test("a baseline captured before verification cannot target an old device", async () => {
    const revoked: string[] = [];
    const relay = new FakeRelay();
    const props = {
      accountSecret: ACCOUNT_SECRET,
      client: relay,
      localDeviceId: "local-device",
      onRevokeDevice: (deviceId: string) => {
        revoked.push(deviceId);
        return true;
      },
      onClose: () => {},
      scanCapable: false
    };
    const { root } = await render({ ...props, devices: [], devicesReady: false });
    await reachSent(root, relay);
    await act(async () => {
      root.update(
        <AddDeviceScreen {...props} devices={["local-device", "old-device"]} devicesReady={false} />
      );
    });
    await flush();
    expect(buttonContaining(root, "This wasn't me")).toBeUndefined();

    await act(async () => {
      root.update(
        <AddDeviceScreen {...props} devices={["local-device", "old-device"]} devicesReady={true} />
      );
    });
    await flush();
    expect(buttonContaining(root, "This wasn't me")).toBeUndefined();

    await act(async () => {
      root.update(
        <AddDeviceScreen
          {...props}
          devices={["local-device", "old-device", "new-device"]}
          devicesReady={true}
        />
      );
    });
    await flush();
    const revoke = buttonContaining(root, "This wasn't me");
    expect(revoke).toBeDefined();
    await act(async () => {
      revoke!.props.onClick();
    });
    await flush();
    expect(revoked).toEqual(["new-device"]);
  });

  test("more than one new device is never revoked as a batch", async () => {
    const revoked: string[] = [];
    const relay = new FakeRelay();
    const base = {
      accountSecret: ACCOUNT_SECRET,
      client: relay,
      localDeviceId: "current-device",
      onRevokeDevice: (deviceId: string) => {
        revoked.push(deviceId);
        return true;
      },
      onClose: () => {},
      scanCapable: false
    };
    const { root } = await render({ ...base, devices: ["old"], devicesReady: true });
    await reachSent(root, relay);
    await act(async () => {
      root.update(
        <AddDeviceScreen {...base} devices={["old", "new-a", "new-b"]} devicesReady={true} />
      );
    });
    await flush();
    act(() => buttonContaining(root, "This wasn't me")?.props.onClick());
    await flush();
    expect(revoked).toEqual([]);
    expect(text(root.root)).toContain("More than one new device appeared.");
  });
});

describe("AddDeviceScreen copy", () => {
  test("title and line come from pairInstructions", async () => {
    const { root } = await render({ scanCapable: false });
    const body = text(root.root);
    expect(body).toContain(pairInstructions({ role: "existing", mode: "present" }).title);
    expect(body).toContain(pairInstructions({ role: "existing", mode: "present" }).line);
    for (const legacy of [
      "twelve words",
      "match phrase",
      "Compare all twelve",
      "spoken",
      "Open camera"
    ]) {
      expect(body.toLowerCase()).not.toContain(legacy);
    }
  });
});
