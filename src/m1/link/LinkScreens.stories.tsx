import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { x25519 } from "@noble/curves/ed25519";
import { AddDeviceScreen } from "./AddDeviceScreen";
import { LinkDeviceScreen } from "./LinkDeviceScreen";
import { LookForCode } from "./LookForCode";
import { PresentCode } from "./PresentCode";
import type { LinkClient, LinkLookupResult, LinkSession, LinkStatusResult } from "./client";
import {
  LINK_TTL_MS,
  deriveLinkKeyV2,
  encodeLinkQrV2,
  linkKeyConfirm,
  linkPresenterConfirm,
  prepareLinkSecretV2,
  releaseLinkSecret
} from "./protocol";

/**
 * Fixture stories for the two device-linking screens. The fixtures are fixed —
 * the same key pair, the same session id, and a clock captured at module load —
 * except the revealed screen story, which runs the real hook and makes a fresh
 * demo key and code per mount. The QR is drawn from the real encoder, so the
 * frame is the real screen at that step and not a mock-up. No real account,
 * relay, or camera is involved.
 */

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const FIXED_NOW = 1_763_000_000_000;
const EXPIRES_AT = Date.now() + LINK_TTL_MS;
const SCANNER_SECRET = new Uint8Array(32).fill(12);
const SCANNER_PUBLIC = x25519.getPublicKey(SCANNER_SECRET);
const ACCOUNT_SECRET = new Uint8Array(32).fill(21);
const PRESENTER_SECRET = new Uint8Array(32).fill(11);
const PRESENTER_PUBLIC = x25519.getPublicKey(PRESENTER_SECRET);
const TOKEN = new Uint8Array(16).fill(7);
const QR_VALUE = encodeLinkQrV2(SESSION_ID, PRESENTER_PUBLIC, TOKEN);
const SWITCHES = [{ mode: "type" as const, label: "Type the code instead" }];
const noop = (): void => {};

function status(overrides: Partial<LinkStatusResult> = {}): LinkStatusResult {
  return {
    sessionId: SESSION_ID,
    status: "open",
    initiatorPub: SCANNER_PUBLIC,
    joinerPub: null,
    nonce: null,
    ciphertext: null,
    pairVersion: 2,
    scannerMode: null,
    joinProof: null,
    keyConfirm: null,
    presenterConfirm: null,
    expiresAt: EXPIRES_AT,
    ...overrides
  };
}

/**
 * The new device's view. The wait never resolves, so the screen stays on the
 * covered QR step.
 */
class WaitingInitiatorClient implements LinkClient {
  async createSession(): Promise<LinkSession> {
    return { sessionId: SESSION_ID, expiresAt: EXPIRES_AT, pairVersion: 2 };
  }

  waitForStatus: LinkClient["waitForStatus"] = (() =>
    new Promise<LinkStatusResult>(() => {})) as LinkClient["waitForStatus"];

  async lookup(): Promise<LinkLookupResult> {
    throw new Error("the new device never looks a code up");
  }

  async join(): Promise<void> {
    throw new Error("the new device never joins");
  }

  async sendSecret(): Promise<void> {
    throw new Error("the new device never sends the secret");
  }

  async confirmPresenter(): Promise<void> {
    throw new Error("the new device never confirms in this fixture");
  }

  async getStatus(): Promise<LinkStatusResult> {
    return status();
  }
}

/**
 * Both waits resolve with a v2 scanner, so the screen reaches the five-word
 * confirmation step.
 */
class ConfirmingInitiatorClient implements LinkClient {
  private presenterPub: Uint8Array | null = null;
  private reads = 0;

  async createSession(input: { initiatorPub: Uint8Array; code: string }): Promise<LinkSession> {
    this.presenterPub = Uint8Array.from(input.initiatorPub);
    return { sessionId: SESSION_ID, expiresAt: EXPIRES_AT, pairVersion: 2 };
  }

  waitForStatus: LinkClient["waitForStatus"] = async () => {
    const presenterPub = this.presenterPub;
    if (presenterPub === null) throw new Error("create first");
    const key = deriveLinkKeyV2({
      secret: SCANNER_SECRET,
      peerPublic: presenterPub,
      sessionId: SESSION_ID,
      mode: "code"
    });
    this.reads += 1;
    if (this.reads === 1) {
      return status({
        status: "joined",
        initiatorPub: presenterPub,
        joinerPub: SCANNER_PUBLIC,
        scannerMode: "code",
        keyConfirm: linkKeyConfirm(key, SESSION_ID, presenterPub, SCANNER_PUBLIC)
      });
    }
    const prepared = prepareLinkSecretV2({
      localSecret: SCANNER_SECRET,
      peerPublic: presenterPub,
      presenterPub,
      scannerPub: SCANNER_PUBLIC,
      sessionId: SESSION_ID,
      accountSecret: ACCOUNT_SECRET,
      mode: "code"
    });
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);
    return status({
      status: "completed",
      initiatorPub: presenterPub,
      joinerPub: SCANNER_PUBLIC,
      scannerMode: "code",
      keyConfirm: linkKeyConfirm(key, SESSION_ID, presenterPub, SCANNER_PUBLIC),
      presenterConfirm: linkPresenterConfirm(key, SESSION_ID, presenterPub, SCANNER_PUBLIC),
      nonce: sealed.nonce,
      ciphertext: sealed.ciphertext
    });
  };

  async lookup(): Promise<LinkLookupResult> {
    throw new Error("the new device never looks a code up");
  }

  async join(): Promise<void> {
    throw new Error("the new device never joins");
  }

  async sendSecret(): Promise<void> {
    throw new Error("the new device never sends the secret");
  }

  async confirmPresenter(): Promise<void> {
    // The fixture scanner publishes its confirmation in the next status.
  }

  async getStatus(): Promise<LinkStatusResult> {
    return status();
  }
}

/** The current device's view: nothing is looked up until the user submits. */
const joinerStoryClient: LinkClient = {
  async createSession(): Promise<LinkSession> {
    return { sessionId: SESSION_ID, expiresAt: EXPIRES_AT, pairVersion: 2 };
  },
  async lookup(): Promise<LinkLookupResult> {
    throw new Error("no lookup before the code is submitted");
  },
  async join(): Promise<void> {
    throw new Error("no join before the code is submitted");
  },
  async sendSecret(): Promise<void> {
    throw new Error("nothing is sealed in a still frame");
  },
  async confirmPresenter(): Promise<void> {
    throw new Error("nothing is confirmed in a still frame");
  },
  async getStatus(): Promise<LinkStatusResult> {
    return status();
  },
  async waitForStatus(): Promise<LinkStatusResult> {
    return new Promise<LinkStatusResult>(() => {});
  }
};

function LinkFrame({ children }: { children: ReactNode }) {
  return (
    <div data-m1-app className="min-h-dvh bg-m1-canvas p-3 text-m1-ink sm:p-6">
      {children}
    </div>
  );
}

const meta = {
  title: "M1/Link",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const InitiatorWaiting: Story = {
  name: "New device — QR and code",
  render: () => (
    <LinkFrame>
      <LinkDeviceScreen
        client={new WaitingInitiatorClient()}
        onLinked={() => {}}
        onCancel={() => {}}
        onUseRecoveryKey={() => {}}
        scanCapable={false}
        now={() => FIXED_NOW}
      />
    </LinkFrame>
  )
};

export const InitiatorConfirm: Story = {
  name: "New device — confirm the five words",
  render: () => (
    <LinkFrame>
      <LinkDeviceScreen
        client={new ConfirmingInitiatorClient()}
        onLinked={() => {}}
        onCancel={() => {}}
        onUseRecoveryKey={() => {}}
        scanCapable={false}
        now={() => FIXED_NOW}
      />
    </LinkFrame>
  )
};

export const ApprovingPresent: Story = {
  name: "Current device — show the QR",
  render: () => (
    <LinkFrame>
      <AddDeviceScreen
        accountSecret={Uint8Array.from(ACCOUNT_SECRET)}
        client={joinerStoryClient}
        onClose={() => {}}
        scanCapable={false}
        now={() => FIXED_NOW}
      />
    </LinkFrame>
  )
};

export const InitiatorRevealed: Story = {
  name: "New device — QR revealed",
  render: () => (
    <LinkFrame>
      <LinkDeviceScreen
        client={new WaitingInitiatorClient()}
        onLinked={() => {}}
        onCancel={() => {}}
        onUseRecoveryKey={() => {}}
        scanCapable={false}
        now={() => FIXED_NOW}
      />
    </LinkFrame>
  ),
  play: async ({ canvasElement }) => {
    const show = Array.from(canvasElement.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Show QR code")
    );
    show?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  }
};

export const PresentCodeCovered: Story = {
  name: "Panel — present, covered",
  render: () => (
    <LinkFrame>
      <PresentCode
        qrValue={null}
        code={null}
        expiresAt={null}
        role="new"
        revealed={false}
        canSwitch
        switches={SWITCHES}
        onReveal={noop}
        onHide={noop}
        onSwitch={noop}
        onCancel={noop}
      />
    </LinkFrame>
  )
};

export const PresentCodeRevealed: Story = {
  name: "Panel — present, revealed",
  render: () => (
    <LinkFrame>
      <PresentCode
        qrValue={QR_VALUE}
        code="482913"
        expiresAt={new Date(EXPIRES_AT).toISOString()}
        role="new"
        revealed
        canSwitch
        switches={SWITCHES}
        onReveal={noop}
        onHide={noop}
        onSwitch={noop}
        onCancel={noop}
      />
    </LinkFrame>
  )
};

export const LookForCodeType: Story = {
  name: "Panel — type the code",
  render: () => (
    <LinkFrame>
      <LookForCode
        role="new"
        cameraError={null}
        switches={SWITCHES}
        canSwitch
        scan={false}
        onScan={noop}
        onCode={noop}
        onSwitch={noop}
        onCancel={noop}
      />
    </LinkFrame>
  )
};

export const LookForCodeScan: Story = {
  name: "Panel — scan the QR",
  render: () => (
    <LinkFrame>
      <LookForCode
        role="new"
        cameraError={null}
        switches={SWITCHES}
        canSwitch
        scan
        loadScanner={() => new Promise(() => {})}
        onScan={noop}
        onCode={noop}
        onSwitch={noop}
        onCancel={noop}
      />
    </LinkFrame>
  )
};
