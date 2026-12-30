/**
 * Per-peer secure session state for the control protocol.
 *
 * A session owns one direction's send counter and the peer direction's replay
 * window. Both sides send `{"v":1,"seq":1,"kind":"ready"}` first; normal
 * messages are allowed only after both `ready` messages were exchanged.
 *
 * Because the relay envelope carries no sequence number and the AAD binds
 * `decimal(seq)`, the receiver tries the only legal next value,
 * `lastAcceptedSeq + 1`, and accepts the message only when AEAD succeeds and
 * the decrypted inner `seq` matches it. This rejects replays, reordering,
 * skipped counters, tampering and wrong-direction keys without advancing state.
 */

import {
  ControlCryptoError,
  base64UrlEncodeJson,
  randomControlNonce,
  sealControlPayload,
  openControlPayload,
  utf8Decode,
  utf8Encode,
  parseJsonText,
  type ControlSessionKeys
} from "./crypto.js";
import {
  CONTROL_PROTOCOL_VERSION,
  CONTROL_READY_KIND,
  CONTROL_REPLY_KIND,
  CONTROL_RESERVED_PAYLOAD_FIELDS,
  createControlSealedPayload,
  isPlainRecord,
  parseControlSealedPayload,
  type ControlInnerMessage,
  type ControlSealedPayload
} from "./protocol.js";

export type ControlSessionErrorCode =
  | "not_ready"
  | "already_ready"
  | "invalid_fields"
  | "invalid_message"
  | "seq_mismatch"
  | "unexpected_message"
  | "decryption_failed"
  | "seal_failed";

export class ControlSessionError extends Error {
  readonly code: ControlSessionErrorCode;

  constructor(code: ControlSessionErrorCode, message: string) {
    super(message);
    this.name = "ControlSessionError";
    this.code = code;
  }
}

export interface ControlSecureChannelOptions {
  readonly role: "initiator" | "responder";
  readonly localDeviceId: string;
  readonly peerDeviceId: string;
  readonly keys: ControlSessionKeys;
  /** Injectable nonce source for deterministic tests; defaults to 12 random bytes. */
  readonly nonce?: () => Uint8Array;
}

export class ControlSecureChannel {
  readonly role: "initiator" | "responder";
  readonly localDeviceId: string;
  readonly peerDeviceId: string;
  private readonly sendKey: Uint8Array;
  private readonly receiveKey: Uint8Array;
  private readonly nonceSource: () => Uint8Array;
  private sendSeq = 0;
  private receiveSeq = 0;
  private sentReady = false;
  private receivedReady = false;

  constructor(options: ControlSecureChannelOptions) {
    if (
      !(options.keys.keyI2R instanceof Uint8Array) ||
      options.keys.keyI2R.byteLength !== 32 ||
      !(options.keys.keyR2I instanceof Uint8Array) ||
      options.keys.keyR2I.byteLength !== 32
    ) {
      throw new ControlSessionError("invalid_fields", "Session keys must be 32 bytes.");
    }
    this.role = options.role;
    this.localDeviceId = options.localDeviceId;
    this.peerDeviceId = options.peerDeviceId;
    this.sendKey = Uint8Array.from(
      options.role === "initiator" ? options.keys.keyI2R : options.keys.keyR2I
    );
    this.receiveKey = Uint8Array.from(
      options.role === "initiator" ? options.keys.keyR2I : options.keys.keyI2R
    );
    this.nonceSource = options.nonce ?? (() => randomControlNonce());
  }

  get readySent(): boolean {
    return this.sentReady;
  }

  get readyReceived(): boolean {
    return this.receivedReady;
  }

  get isReady(): boolean {
    return this.sentReady && this.receivedReady;
  }

  /** Next send counter value; 1 is reserved for `ready`. */
  get nextSendSeq(): number {
    return this.sendSeq + 1;
  }

  /** Highest accepted inbound sequence number, 0 before `ready`. */
  get lastAcceptedSeq(): number {
    return this.receiveSeq;
  }

  private seal(seq: number, inner: Record<string, unknown>): ControlSealedPayload {
    let plaintext: Uint8Array;
    try {
      const text = JSON.stringify(inner);
      if (text === undefined) throw new Error("not serializable");
      plaintext = utf8Encode(text);
    } catch {
      throw new ControlSessionError("invalid_fields", "Inner control message is not serializable.");
    }
    let nonce: Uint8Array;
    try {
      nonce = this.nonceSource();
    } catch {
      throw new ControlSessionError("seal_failed", "Failed to generate a control nonce.");
    }
    try {
      const ciphertext = sealControlPayload({
        key: this.sendKey,
        nonce,
        senderDeviceId: this.localDeviceId,
        receiverDeviceId: this.peerDeviceId,
        seq,
        plaintext
      });
      return createControlSealedPayload(nonce, ciphertext);
    } catch (error) {
      if (error instanceof ControlCryptoError || error instanceof ControlSessionError) {
        throw new ControlSessionError("seal_failed", "Failed to seal control payload.");
      }
      throw new ControlSessionError("seal_failed", "Failed to seal control payload.");
    }
  }

  /** Builds the mandatory first message `{"v":1,"seq":1,"kind":"ready"}`. */
  encodeReady(): ControlSealedPayload {
    if (this.sentReady) {
      throw new ControlSessionError("already_ready", "Ready message was already sent.");
    }
    const seq = this.sendSeq + 1;
    const payload = this.seal(seq, { v: CONTROL_PROTOCOL_VERSION, seq, kind: CONTROL_READY_KIND });
    this.sendSeq = seq;
    this.sentReady = true;
    return payload;
  }

  /**
   * Encrypts a normal inner message. Requires both sides to have exchanged
   * `ready`; assigns the next transport sequence number automatically.
   */
  encodeMessage(
    kind: string,
    fields: Readonly<Record<string, unknown>> = {},
    requestId?: string
  ): ControlSealedPayload {
    if (typeof kind !== "string" || kind.length < 1 || kind.length > 100) {
      throw new ControlSessionError("invalid_fields", "Inner message kind is invalid.");
    }
    if (!isPlainRecord(fields)) {
      throw new ControlSessionError("invalid_fields", "Inner message fields must be an object.");
    }
    if (!this.isReady) {
      throw new ControlSessionError("not_ready", "Secure session is not ready.");
    }
    for (const key of Object.keys(fields)) {
      if (CONTROL_RESERVED_PAYLOAD_FIELDS.includes(key)) {
        throw new ControlSessionError(
          "invalid_fields",
          "Inner message fields must not override transport fields."
        );
      }
    }
    if (
      requestId !== undefined &&
      (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 100)
    ) {
      throw new ControlSessionError("invalid_fields", "Inner message request id is invalid.");
    }
    const seq = this.sendSeq + 1;
    const inner: Record<string, unknown> = {
      v: CONTROL_PROTOCOL_VERSION,
      seq,
      kind,
      ...(requestId === undefined ? {} : { requestId }),
      ...fields
    };
    const payload = this.seal(seq, inner);
    this.sendSeq = seq;
    return payload;
  }

  /** Serializes an encoded sealed payload for a relay frame payload field. */
  static encodePayloadJson(payload: ControlSealedPayload): string {
    return base64UrlEncodeJson(payload);
  }

  /**
   * Opens one inbound encrypted relay payload. Enforces the expected next
   * sequence number, first-message `ready`, replay rejection and AEAD AAD.
   */
  open(raw: unknown): ControlInnerMessage {
    const parsed = parseControlSealedPayload(raw);
    if (parsed === null) {
      throw new ControlSessionError("invalid_message", "Malformed encrypted control payload.");
    }
    const expectedSeq = this.receiveSeq + 1;
    let plaintext: Uint8Array;
    try {
      plaintext = openControlPayload({
        key: this.receiveKey,
        nonce: parsed.nonce,
        senderDeviceId: this.peerDeviceId,
        receiverDeviceId: this.localDeviceId,
        seq: expectedSeq,
        ciphertext: parsed.ciphertext
      });
    } catch (error) {
      if (error instanceof ControlCryptoError) {
        throw new ControlSessionError(
          "decryption_failed",
          "Control payload authentication failed."
        );
      }
      throw new ControlSessionError("decryption_failed", "Control payload authentication failed.");
    }
    let inner: unknown;
    try {
      inner = parseJsonText(utf8Decode(plaintext));
    } catch {
      throw new ControlSessionError("invalid_message", "Malformed inner control message.");
    }
    if (!isPlainRecord(inner)) {
      throw new ControlSessionError("invalid_message", "Malformed inner control message.");
    }
    if (inner.v !== CONTROL_PROTOCOL_VERSION) {
      throw new ControlSessionError("invalid_message", "Unsupported inner protocol version.");
    }
    if (typeof inner.kind !== "string" || inner.kind.length < 1 || inner.kind.length > 100) {
      throw new ControlSessionError("invalid_message", "Malformed inner message kind.");
    }
    if (typeof inner.seq !== "number" || !Number.isSafeInteger(inner.seq) || inner.seq < 1) {
      throw new ControlSessionError("invalid_message", "Malformed inner sequence number.");
    }
    if (inner.seq !== expectedSeq) {
      throw new ControlSessionError("seq_mismatch", "Inner sequence number is not the next value.");
    }
    if (this.receiveSeq === 0) {
      if (inner.kind !== CONTROL_READY_KIND) {
        throw new ControlSessionError("unexpected_message", "First inner message must be ready.");
      }
      this.receivedReady = true;
    } else if (inner.kind === CONTROL_READY_KIND) {
      throw new ControlSessionError("unexpected_message", "Unexpected duplicate ready message.");
    } else if (inner.kind === CONTROL_REPLY_KIND && typeof inner.requestId !== "string") {
      throw new ControlSessionError("invalid_message", "Reply is missing a request id.");
    }
    this.receiveSeq = expectedSeq;
    return inner as unknown as ControlInnerMessage;
  }
}
