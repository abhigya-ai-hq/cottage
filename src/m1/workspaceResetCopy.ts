/**
 * Controlled copy for workspace reset failures. Backend text is never shown;
 * each error kind maps to one fixed sentence.
 */

import { WorkspaceAccessError } from "./workspaceAccess";

export const RESET_DID_NOT_FINISH_COPY = "Reset didn't finish. Try again.";
export const RESET_LEGACY_COPY =
  "Reset isn't available for this workspace yet. Nothing was deleted. Use your recovery key on this device, or open Cottage on another signed-in device, then try again. If you have neither, reset isn't possible.";
export const RESET_SUCCEEDED_CREATE_FAILED_COPY =
  "Your old workspace was reset, but the new one couldn't be created. Try again.";

function isSameLocalDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

/** 24-hour preflight limit copy, using the server's retry hint when valid. */
export function resetQuotaMessage(retryAt: string | null | undefined, nowMs = Date.now()): string {
  const prefix = "You can reset only once every 24 hours.";
  if (typeof retryAt !== "string" || retryAt.trim() === "") {
    return `${prefix} Try again later.`;
  }
  const date = new Date(retryAt);
  if (Number.isNaN(date.getTime())) return `${prefix} Try again later.`;
  const now = new Date(nowMs);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  let time: string;
  try {
    time = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit"
    }).format(date);
  } catch {
    return `${prefix} Try again later.`;
  }
  if (isSameLocalDay(date, tomorrow)) {
    return `${prefix} Try again tomorrow after ${time}.`;
  }
  let day: string;
  try {
    day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(date);
  } catch {
    return `${prefix} Try again later.`;
  }
  return `${prefix} Try again on ${day} after ${time}.`;
}

/** Single mapping for every reset entry point. */
export function resetErrorMessage(error: unknown, nowMs = Date.now()): string {
  if (error instanceof WorkspaceAccessError) {
    if (error.code === "quota_reset_limited") return resetQuotaMessage(error.retryAt, nowMs);
    if (error.code === "reset_unsupported_legacy") return RESET_LEGACY_COPY;
  }
  return RESET_DID_NOT_FINISH_COPY;
}
