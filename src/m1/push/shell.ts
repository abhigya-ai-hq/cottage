/**
 * Shell wiring for push lifecycle.
 *
 * The composition root feeds auth, device-ready, and device-revoked state into
 * this controller. Updates run in order so a quick sign-in/sign-out cannot
 * invert registration and deletion.
 */

import type { PushRegistrationService } from "./service";

export interface PushShellState {
  /** The signed-in user id, or null when signed out or still restoring auth. */
  readonly authUserId: string | null;
  /** True once the current device is considered revoked/removed. */
  readonly removed: boolean;
  /** The local linked device id, or null until credentials are ready. */
  readonly deviceId: string | null;
}

export class PushShellController {
  private readonly service: PushRegistrationService;
  private chain: Promise<void> = Promise.resolve();

  constructor(service: PushRegistrationService) {
    this.service = service;
  }

  async start(): Promise<void> {
    await this.service.start();
  }

  stop(): void {
    this.service.stop();
  }

  /** Applies one shell snapshot in FIFO order. */
  update(state: PushShellState): Promise<void> {
    const run = async (): Promise<void> => {
      if (state.removed) {
        await this.service.setRevoked(true);
        await this.service.setAuthState("signed-out");
        return;
      }
      await this.service.setRevoked(false);
      await this.service.setAuthState(state.authUserId === null ? "signed-out" : "signed-in");
    };
    this.chain = this.chain.then(run, run).catch(() => {});
    return this.chain;
  }
}
