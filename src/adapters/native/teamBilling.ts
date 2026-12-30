/**
 * Shared native Team billing bridge for desktop and mobile shells.
 *
 * Every operation is sent as one narrow `m1_billing_team_request` call with an
 * operation name and validated fields; Rust owns URL, method, and body
 * construction. Replies are parsed through the web allowlist so no internal
 * field or raw backend message can reach component state. The module carries
 * no desktop-only imports.
 */

import type {
  BillingTeamAcceptResult,
  BillingTeamAckResult,
  BillingTeamCheckoutRequest,
  BillingTeamCheckoutResult,
  BillingTeamDetailResult,
  BillingTeamInviteRequest,
  BillingTeamInviteResult,
  BillingTeamMemberRequest,
  BillingTeamMemberRoleRequest,
  BillingTeamPort,
  BillingTeamPreviewResult,
  BillingTeamRevokeInviteRequest,
  BillingTeamSeatsRequest,
  BillingTeamSwitchResult
} from "@/ports/billing";
import {
  parseBillingInviteToken,
  parseBillingTeamAcceptReply,
  parseBillingTeamAckReply,
  parseBillingTeamCheckoutReply,
  parseBillingTeamCheckoutRequest,
  parseBillingTeamDetailReply,
  parseBillingTeamInviteReply,
  parseBillingTeamInviteRequest,
  parseBillingTeamMemberRequest,
  parseBillingTeamMemberRoleRequest,
  parseBillingTeamPreviewReply,
  parseBillingTeamRevokeInviteRequest,
  parseBillingTeamSeatsRequest,
  parseBillingTeamSwitchReply,
  parseBillingWorkspaceId
} from "@/adapters/web/billing";

export type TeamBillingInvoke = <T>(
  command: string,
  args?: Record<string, unknown>
) => Promise<T>;

export const TEAM_BILLING_COMMAND = "m1_billing_team_request";

interface FetchReply {
  readonly status: number;
  readonly body: string;
}

type BridgeErrorKind = "network" | "unauthenticated" | "unavailable" | "invalid" | "unknown";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Tauri rejects with a code string, or a bridge may reject with an object that
 * carries one. A message is never used: only a `code` field is trusted.
 */
function errorCode(error: unknown): string | null {
  if (typeof error === "string") return error;
  const record = asRecord(error);
  return record !== null && typeof record.code === "string" ? record.code : null;
}

/** Rust bridge error codes. Anything unlisted is deliberately opaque. */
function rustErrorKind(error: unknown): BridgeErrorKind {
  switch (errorCode(error)) {
    case "network":
      return "network";
    case "signed-out":
    case "unauthorized":
      return "unauthenticated";
    case "unavailable":
      return "unavailable";
    case "invalid":
      return "invalid";
    default:
      return "unknown";
  }
}

function detailFailure(error: unknown): BillingTeamDetailResult {
  switch (rustErrorKind(error)) {
    case "network":
      return { kind: "network" };
    case "unauthenticated":
      return { kind: "unauthenticated" };
    default:
      return { kind: "unknown" };
  }
}

function switchFailure(error: unknown): BillingTeamSwitchResult {
  switch (rustErrorKind(error)) {
    case "network":
      return { kind: "network" };
    case "unauthenticated":
      return { kind: "unauthenticated" };
    case "invalid":
      return { kind: "invalid" };
    default:
      return { kind: "unknown" };
  }
}

function parseFetchReply(value: unknown): FetchReply | null {
  const record = asRecord(value);
  if (record === null) return null;
  const { status, body } = record;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    typeof body !== "string"
  ) {
    return null;
  }
  return { status, body };
}

export function createTeamBillingClient(invoke: TeamBillingInvoke): BillingTeamPort {
  async function call(request: Record<string, unknown>): Promise<FetchReply | null> {
    let reply: FetchReply | null;
    try {
      reply = parseFetchReply(await invoke<unknown>(TEAM_BILLING_COMMAND, { request }));
    } catch (error) {
      throw error;
    }
    return reply;
  }

  return {
    async switchWorkspace(workspaceId: string): Promise<BillingTeamSwitchResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "switchWorkspace", workspaceId: id });
      } catch (error) {
        return switchFailure(error);
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamSwitchReply(reply.status, reply.body);
    },

    async createCheckout(request: BillingTeamCheckoutRequest): Promise<BillingTeamCheckoutResult> {
      const safe = parseBillingTeamCheckoutRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "teamCheckout",
          name: safe.name,
          seats: safe.seats,
          billingCycle: safe.billingCycle,
          currency: safe.currency
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamCheckoutReply(reply.status, reply.body);
    },

    async getTeam(workspaceId: string): Promise<BillingTeamDetailResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "unknown" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "teamDetail", workspaceId: id });
      } catch (error) {
        return detailFailure(error);
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamDetailReply(reply.status, reply.body);
    },

    async inviteMember(request: BillingTeamInviteRequest): Promise<BillingTeamInviteResult> {
      const safe = parseBillingTeamInviteRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "inviteMember",
          workspaceId: safe.workspaceId,
          email: safe.email,
          role: safe.role
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamInviteReply(reply.status, reply.body);
    },

    async revokeInvite(request: BillingTeamRevokeInviteRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamRevokeInviteRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "revokeInvite",
          workspaceId: safe.workspaceId,
          inviteId: safe.inviteId
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("revokeInvite", reply.status, reply.body);
    },

    async previewInvite(token: string): Promise<BillingTeamPreviewResult> {
      const safe = parseBillingInviteToken(token);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "previewInvite", token: safe });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamPreviewReply(reply.status, reply.body);
    },

    async acceptInvite(token: string): Promise<BillingTeamAcceptResult> {
      const safe = parseBillingInviteToken(token);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "acceptInvite", token: safe });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAcceptReply(reply.status, reply.body);
    },

    async updateMemberRole(
      request: BillingTeamMemberRoleRequest
    ): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRoleRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "updateMemberRole",
          workspaceId: safe.workspaceId,
          userId: safe.userId,
          role: safe.role
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("updateMemberRole", reply.status, reply.body);
    },

    async removeMember(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "removeMember",
          workspaceId: safe.workspaceId,
          userId: safe.userId
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("removeMember", reply.status, reply.body);
    },

    async leaveTeam(workspaceId: string): Promise<BillingTeamAckResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "leaveTeam", workspaceId: id });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("leaveTeam", reply.status, reply.body);
    },

    async transferOwnership(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "transferOwnership",
          workspaceId: safe.workspaceId,
          userId: safe.userId
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("transferOwnership", reply.status, reply.body);
    },

    async updateSeats(request: BillingTeamSeatsRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamSeatsRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({
          op: "updateSeats",
          workspaceId: safe.workspaceId,
          seats: safe.seats
        });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("updateSeats", reply.status, reply.body);
    },

    async cancelTeam(workspaceId: string): Promise<BillingTeamAckResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = await call({ op: "cancelTeam", workspaceId: id });
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      return parseBillingTeamAckReply("cancelTeam", reply.status, reply.body);
    }
  };
}
