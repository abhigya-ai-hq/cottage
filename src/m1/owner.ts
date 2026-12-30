/**
 * Owner identity derived from the Account Secret.
 *
 * The Account Secret is random and independent of the recovery key. The
 * recovery key only unwraps the account envelope; changing it never changes the
 * Evolu owner, so synced history is not re-encrypted.
 */

import { OwnerSecret, createAppOwner, type AppOwner, type OwnerId } from "@evolu/common";
import { deriveOwnerSecret } from "./accountSecret";

/** Derives the Evolu AppOwner for an Account Secret. */
export function createM1Owner(accountSecret: Uint8Array): AppOwner {
  const ownerSecret = OwnerSecret.orThrow(deriveOwnerSecret(accountSecret));
  return createAppOwner(ownerSecret);
}

export function shortOwnerId(ownerId: OwnerId): string {
  return ownerId.length <= 14 ? ownerId : `${ownerId.slice(0, 8)}…${ownerId.slice(-4)}`;
}
