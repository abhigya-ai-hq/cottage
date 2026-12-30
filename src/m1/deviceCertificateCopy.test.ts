import { expect, test } from "bun:test";
import { DeviceCertError, type DeviceCertErrorCode } from "@/ports/deviceCert";
import {
  deviceCertificateNoticeCopy,
  type DeviceCertificateNoticeAction
} from "./deviceCertificateCopy";

function copy(code: DeviceCertErrorCode, enforced = true, withheld = true) {
  return deviceCertificateNoticeCopy({
    error: new DeviceCertError(code),
    enforced,
    withheld
  });
}

test("a live transport never announces a refusal, whatever the last attempt said", () => {
  // Regression: a forced refresh that fails while the previous certificate
  // still has time left keeps its transport and records the error. Announcing
  // "nothing is sent" over a working session was a false, permanent banner.
  expect(
    deviceCertificateNoticeCopy({
      error: new DeviceCertError("network"),
      enforced: true,
      withheld: false
    })
  ).toBeNull();
  expect(
    deviceCertificateNoticeCopy({
      error: new DeviceCertError("server-error"),
      enforced: true,
      withheld: false
    })
  ).toBeNull();
  // Every code follows the transport: withheld is the invariant, not the code.
  for (const code of ["device-limit", "unauthorized", "invalid", "unavailable"] as const) {
    expect(
      deviceCertificateNoticeCopy({
        error: new DeviceCertError(code),
        enforced: true,
        withheld: false
      })
    ).toBeNull();
  }
});

test("every terminal certificate refusal has fixed, specific copy", () => {
  const expected: Record<
    string,
    { title: string; action: DeviceCertificateNoticeAction; label: string }
  > = {
    "device-limit": {
      title: "This account has reached its device limit",
      action: "manage-devices",
      label: "Manage devices"
    },
    "device-owner-mismatch": {
      title: "This device belongs to another account",
      action: "relink",
      label: "Link again"
    },
    "invalid-credential": {
      title: "This device needs to be linked again",
      action: "relink",
      label: "Link again"
    },
    "owner-not-registered": {
      title: "This device isn't linked",
      action: "relink",
      label: "Link again"
    },
    unauthorized: {
      title: "Your sign-in is no longer valid",
      action: "sign-in",
      label: "Sign in again"
    },
    invalid: {
      title: "This device isn't ready yet",
      action: "retry",
      label: "Retry"
    },
    unavailable: {
      title: "This device isn't ready yet",
      action: "retry",
      label: "Retry"
    }
  };
  for (const [code, want] of Object.entries(expected)) {
    const notice = copy(code as DeviceCertErrorCode);
    expect(notice).not.toBeNull();
    expect(notice?.title).toBe(want.title);
    expect(notice?.action).toBe(want.action);
    expect(notice?.actionLabel).toBe(want.label);
    expect(notice?.body.length).toBeGreaterThan(20);
  }
});

test("a revoked device is left to the removed-device screen", () => {
  expect(copy("device_revoked")).toBeNull();
  expect(deviceCertificateNoticeCopy({ error: null, enforced: true, withheld: false })).toBeNull();
});

test("the device cap offers the devices screen and a retry to use after it", () => {
  const limit = copy("device-limit");
  expect(limit?.action).toBe("manage-devices");
  expect(limit?.actionLabel).toBe("Manage devices");
  expect(limit?.body).toContain("Remove a device you no longer use");
  // Freeing a slot happens on another screen; the notice must carry the way
  // back or the cap is a dead end.
  expect(limit?.secondaryAction).toBe("retry");
  expect(limit?.secondaryActionLabel).toBe("Retry");

  // Only the cap needs two actions.
  expect(copy("owner-not-registered")?.secondaryAction).toBeUndefined();
});

test("an owner refusal links again while a session refusal signs in", () => {
  // Signing in reloads the same local Account Secret and recreates the same
  // owner, so it cannot change "this account does not own the workspace". A
  // session refusal is the one case sign-in does fix.
  expect(copy("owner-not-registered")?.action).toBe("relink");
  expect(copy("owner-not-registered")?.body).toContain("Link this device again");
  expect(copy("owner-not-registered")?.body).not.toContain("Sign in");
  expect(copy("unauthorized")?.action).toBe("sign-in");
  expect(copy("unauthorized")?.body).toContain("Sign in again");
});

test("a transient failure is announced only when it withheld transport", () => {
  // Pre-enforcement falls back to the configured URLs, so the app still syncs
  // the old way and is not local-only.
  expect(copy("network", false, false)).toBeNull();
  expect(copy("timeout", false, false)).toBeNull();
  expect(copy("network", true, true)?.title).toBe("This device isn't ready yet");
  expect(copy("timeout", true, true)?.title).toBe("This device isn't ready yet");
  expect(copy("rate-limited", true, true)?.action).toBe("retry");
  expect(copy("server-error", true, true)?.action).toBe("retry");
});
