import { expect, test } from "bun:test";
import type { BillingOverview } from "@/ports/billing";
import { WEBSITE_TEAM_CATALOG } from "@/m1/fixtures/billingWebsite";
import {
  activeTeamWorkspace,
  CYCLE_LABELS,
  teamAckErrorMessage,
  teamCreateErrorMessage,
  teamDetailErrorMessage,
  teamPricePreview,
  teamSwitchErrorMessage
} from "./teamFormat";

test("billing cycle labels are customer-facing Monthly and Annual", () => {
  expect(CYCLE_LABELS).toEqual({ monthly: "Monthly", yearly: "Annual" });
});

test("legacy team price preview uses tax-inclusive per-seat totals and GST breakup", () => {
  const preview = teamPricePreview(WEBSITE_TEAM_CATALOG, "monthly", "INR", 2);
  expect(preview.perSeatMinor).toBe(589900);
  expect(preview.totalMinor).toBe(1179800);
  expect(preview.taxLine).toBe("Includes 18% GST (₹9,998 + ₹1,800)");

  const yearly = teamPricePreview(WEBSITE_TEAM_CATALOG, "yearly", "USD", 3);
  expect(yearly.perSeatMinor).toBe(49900);
  expect(yearly.totalMinor).toBe(149700);
  expect(yearly.taxLine).toBe("Plus applicable tax");
});

test("only a team workspace is reported as the active team", () => {
  const personal: Pick<BillingOverview, "activeWorkspaceId" | "workspaces"> = {
    activeWorkspaceId: "personal",
    workspaces: [
      {
        id: "personal",
        kind: "personal",
        name: "Personal",
        role: null,
        seatCount: null,
        active: true
      },
      {
        id: "ws-team",
        kind: "team",
        name: "Acme",
        role: "owner",
        seatCount: 3,
        active: false
      }
    ]
  };
  expect(activeTeamWorkspace(personal)).toBeNull();
  expect(activeTeamWorkspace({ ...personal, activeWorkspaceId: "ws-team" })?.id).toBe("ws-team");
});

test("fixed Team error copy uses the Teams product name where it is product-level", () => {
  expect(teamAckErrorMessage("conflict", "cancel")).toBe("Teams billing isn't active.");
  expect(teamAckErrorMessage("conflict", "seats")).toContain("Teams plan is active");
  expect(teamAckErrorMessage("unavailable", "seats")).toBe(
    "Teams changes aren't available right now. Try again later."
  );
  expect(teamCreateErrorMessage("team-unavailable")).toContain("Teams plans");
  expect(teamCreateErrorMessage("already-subscribed")).toContain("Teams plan");
  expect(teamCreateErrorMessage("unauthenticated")).toBe("Sign in to create a Teams plan.");
  expect(teamCreateErrorMessage("unknown")).toBe("Couldn't start Teams checkout. Try again.");
  expect(teamDetailErrorMessage("network")).toBe(
    "Couldn't load this team. Check your connection and try again."
  );
  expect(teamSwitchErrorMessage("invalid")).toBe("That workspace is no longer available.");
});
