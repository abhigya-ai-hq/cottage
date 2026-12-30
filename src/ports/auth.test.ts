import { expect, test } from "bun:test";
import { AuthFailure, isInvalidCredentials, safeAuthMessage } from "./auth";

test("safeAuthMessage maps every known code to fixed copy", () => {
  expect(safeAuthMessage("INVALID_EMAIL_OR_PASSWORD")).toBe("Email or password is incorrect.");
  expect(safeAuthMessage("USER_ALREADY_EXISTS")).toBe("An account with that email already exists.");
  expect(safeAuthMessage("PASSWORD_TOO_SHORT")).toBe("Use a password of at least 12 characters.");
  expect(safeAuthMessage("EMAIL_NOT_VERIFIED")).toBe(
    "Verify your email address before signing in."
  );
  expect(safeAuthMessage("RATE_LIMITED")).toBe("Too many attempts. Wait a moment and try again.");
  expect(safeAuthMessage("network")).toBe("Could not reach the sign-in service. Try again.");
});

test("safeAuthMessage treats TOO_MANY_REQUESTS as the rate-limit code", () => {
  expect(safeAuthMessage("TOO_MANY_REQUESTS")).toBe(safeAuthMessage("RATE_LIMITED"));
});

test("safeAuthMessage never echoes unknown backend text", () => {
  const raw = "Key (email)=(someone@example.test) already exists";
  for (const code of [raw, "", "SOMETHING_NEW", null, undefined]) {
    expect(safeAuthMessage(code)).toBe("Sign-in failed. Try again.");
  }
});

test("isInvalidCredentials accepts only the generic credential code", () => {
  expect(isInvalidCredentials(new AuthFailure("INVALID_EMAIL_OR_PASSWORD"))).toBe(true);
  expect(isInvalidCredentials(new AuthFailure("network"))).toBe(false);
  expect(isInvalidCredentials(new Error("INVALID_EMAIL_OR_PASSWORD"))).toBe(false);
  expect(isInvalidCredentials(null)).toBe(false);
});

test("AuthFailure carries only the code and the mapped copy", () => {
  const failure = new AuthFailure("INVALID_EMAIL_OR_PASSWORD");
  expect(failure.code).toBe("INVALID_EMAIL_OR_PASSWORD");
  expect(failure.message).toBe("Email or password is incorrect.");
  expect(failure.name).toBe("AuthFailure");
  expect(failure.status).toBeUndefined();
});
