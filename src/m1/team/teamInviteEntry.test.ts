import { describe, expect, test } from "bun:test";
import {
  isTeamInviteEntry,
  readTeamInviteTokenFromHash,
  stripTeamInviteFragment
} from "./teamInviteEntry";
import {
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  clampTeamSeats,
  isValidInviteEmail,
  teamAckErrorMessage,
  teamCreateErrorMessage,
  teamInviteErrorMessage,
  teamPricePreview,
  teamSubscriptionLabel,
  validateTeamName
} from "./teamFormat";
import type { BillingTeamCatalog } from "@/ports/billing";

const TOKEN = "A".repeat(43);

describe("team invite entry", () => {
  test("matches /team-invite and its trailing slash only", () => {
    expect(isTeamInviteEntry({ pathname: "/team-invite" })).toBe(true);
    expect(isTeamInviteEntry({ pathname: "/team-invite/" })).toBe(true);
    for (const pathname of ["/", "/team-invite-old", "/team-invite/nested", "/device"]) {
      expect(isTeamInviteEntry({ pathname })).toBe(false);
    }
  });

  test("reads a strict base64url token from the fragment only", () => {
    expect(readTeamInviteTokenFromHash(`#token=${TOKEN}`)).toBe(TOKEN);
    expect(readTeamInviteTokenFromHash(`#token=${"b".repeat(32)}`)).toBe("b".repeat(32));
    expect(readTeamInviteTokenFromHash(`#token=${"c".repeat(128)}`)).toBe("c".repeat(128));

    for (const hash of [
      "",
      "#",
      `#token=${"c".repeat(31)}`,
      `#token=${"c".repeat(129)}`,
      `#token=${TOKEN}=`,
      `#token=${TOKEN}&extra=1`,
      `#token=${TOKEN}/`,
      `#token=${TOKEN}+`,
      `#other=${TOKEN}`,
      `#token=${TOKEN}\n`
    ]) {
      expect(readTeamInviteTokenFromHash(hash)).toBeNull();
    }
  });

  test("strips the fragment but preserves path and query", () => {
    const calls: Array<{ state: unknown; title: string; url: string }> = [];
    const history = {
      state: { marker: 1 },
      replaceState(state: unknown, title: string, url?: string | URL | null) {
        calls.push({ state, title, url: String(url) });
      }
    };
    stripTeamInviteFragment(
      { href: `https://app.example.test/team-invite?from=email#token=${TOKEN}` },
      history
    );
    expect(calls).toEqual([
      {
        state: { marker: 1 },
        title: "",
        url: "/team-invite?from=email"
      }
    ]);
  });

  test("does not touch history without a fragment or with a malformed URL", () => {
    let calls = 0;
    const history = {
      state: null,
      replaceState() {
        calls += 1;
      }
    };
    stripTeamInviteFragment({ href: "https://app.example.test/team-invite" }, history);
    stripTeamInviteFragment({ href: "not a url" }, history);
    expect(calls).toBe(0);
  });
});

describe("team format helpers", () => {
  const catalog: Pick<BillingTeamCatalog, "prices"> = {
    prices: {
      USD: { monthlyMinor: 1000, yearlyMinor: 10000, taxIncluded: false },
      INR: {
        monthlyMinor: 118000,
        yearlyMinor: 1180000,
        baseMonthlyMinor: 100000,
        taxMonthlyMinor: 18000,
        baseYearlyMinor: 1000000,
        taxYearlyMinor: 180000,
        taxIncluded: true
      }
    }
  };

  test("computes per-seat and total previews for both cycles and currencies", () => {
    expect(teamPricePreview(catalog, "monthly", "USD", 3)).toEqual({
      perSeatMinor: 1000,
      totalMinor: 3000,
      taxLine: "Plus applicable tax"
    });
    expect(teamPricePreview(catalog, "yearly", "USD", 4)).toEqual({
      perSeatMinor: 10000,
      totalMinor: 40000,
      taxLine: "Plus applicable tax"
    });
    const inr = teamPricePreview(catalog, "monthly", "INR", 2);
    expect(inr.perSeatMinor).toBe(118000);
    expect(inr.totalMinor).toBe(236000);
    expect(inr.taxLine).toContain("18% GST");
  });

  test("validates name, email, and seat bounds", () => {
    expect(validateTeamName("  Acme Product  ")).toEqual({ ok: true, value: "Acme Product" });
    expect(validateTeamName("   ").ok).toBe(false);
    expect(validateTeamName("x".repeat(81)).ok).toBe(false);
    expect(validateTeamName("Acme\u0000Product").ok).toBe(false);
    expect(validateTeamName("Acme\nProduct").ok).toBe(false);

    expect(isValidInviteEmail("teammate@example.test")).toBe(true);
    expect(isValidInviteEmail("not-an-email")).toBe(false);
    expect(isValidInviteEmail("a@b")).toBe(false);
    expect(isValidInviteEmail(`${"a".repeat(260)}@example.test`)).toBe(false);

    expect(TEAM_MIN_SEATS).toBe(2);
    expect(TEAM_MAX_SEATS).toBe(50);
    expect(clampTeamSeats(1)).toBe(2);
    expect(clampTeamSeats(100)).toBe(50);
    expect(clampTeamSeats(Number.NaN)).toBe(2);
    expect(clampTeamSeats(5, 4)).toBe(5);
  });

  test("labels subscription states and maps fixed safe errors", () => {
    expect(teamSubscriptionLabel(null)).toBe("No subscription");
    expect(teamAckErrorMessage("forbidden", "remove")).toContain("permission");
    expect(teamAckErrorMessage("conflict", "leave")).toBe(
      "Transfer ownership before leaving the team."
    );
    expect(teamAckErrorMessage("conflict", "seats")).toContain("seats in use");
    expect(teamAckErrorMessage("conflict", "cancel")).toBe("Teams billing isn't active.");
    expect(teamCreateErrorMessage("team-unavailable")).toContain("Teams plans");
    expect(teamInviteErrorMessage("network")).toContain("connection");
    for (const message of [
      teamAckErrorMessage("unknown", "role"),
      teamCreateErrorMessage("unknown"),
      teamInviteErrorMessage("conflict")
    ]) {
      expect(message).not.toContain("razorpay");
      expect(message).not.toContain("http");
    }
  });
});
