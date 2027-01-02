import { afterEach, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { PasswordResetFailure, type PasswordResetPort } from "@/adapters/better-auth/http";
import {
  SocialUnavailableFailure,
  SOCIAL_FAILED_MESSAGE,
  SOCIAL_UNAVAILABLE_MESSAGE,
  type GoogleSignInPort
} from "@/adapters/better-auth/social";
import { AuthFailure } from "@/ports/auth";
import { M1AuthGate, type M1AuthGateProps, type M1NativeSignInGate } from "./M1AuthGate";
import { captureReferralCodeFromUrl, pendingReferralCode } from "./referral/attribution";

const RESET_SENT_COPY =
  "If an account exists for that address, we sent a link to choose a new password. Check your inbox and spam folder.";

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  pendingReferralCode.clear();
  (globalThis as { window?: unknown }).window = originalWindow;
});

const baseProps: M1AuthGateProps = {
  status: "signed-out",
  message: null,
  pendingEmail: null,
  onSignIn: async () => {},
  onSignUp: async () => {},
  onResend: async () => {},
  onSignOut: () => {},
  onRetry: () => {}
};

function native(overrides: Partial<M1NativeSignInGate> = {}): M1NativeSignInGate {
  return {
    state: "idle",
    userCode: null,
    verificationUri: null,
    onBegin: async () => {},
    onCancel: async () => {},
    onSignInWithPassword: async () => {},
    onSignUpWithPassword: async () => {},
    onSignInWithGoogle: async () => {},
    onCancelGoogle: async () => {},
    onRequestPasswordReset: async () => {},
    ...overrides
  };
}

async function render(props: M1AuthGateProps): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<M1AuthGate {...props} />);
  });
  return tree;
}

/**
 * `react-test-renderer` has no DOM. Focus is observed through the node mock
 * React attaches to every host ref: the recorder names the element it focused
 * by its `id`, which is stable for the subjects of these tests.
 */
type FocusRecorder = {
  readonly focused: string[];
  readonly createNodeMock: (element: ReactElement) => { focus(): void };
};

function focusRecorder(): FocusRecorder {
  const focused: string[] = [];
  return {
    focused,
    createNodeMock: (element) => {
      const props = element.props as Record<string, unknown>;
      const name =
        typeof props.id === "string"
          ? props.id
          : typeof props.role === "string"
            ? `role:${props.role}`
            : String(element.type);
      return {
        focus: () => {
          focused.push(name);
        }
      };
    }
  };
}

async function renderWithFocus(
  props: M1AuthGateProps,
  recorder: FocusRecorder
): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<M1AuthGate {...props} />, { createNodeMock: recorder.createNodeMock });
  });
  return tree;
}

function text(tree: ReactTestRenderer): string {
  return JSON.stringify(tree.toJSON());
}

function button(tree: ReactTestRenderer, label: string) {
  return tree.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function input(tree: ReactTestRenderer, id: string) {
  return tree.root.findAllByType("input").find((node) => node.props.id === id);
}

function resetPort(overrides: Partial<PasswordResetPort> = {}): PasswordResetPort {
  return {
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    ...overrides
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Types the address and continues to the password screen. */
async function goToPassword(tree: ReactTestRenderer, email = "person@example.test"): Promise<void> {
  await act(async () => {
    tree.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-email")
      ?.props.onChange({ target: { value: email } });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
  });
}

/** Opens the reset request state from the password screen and submits `email`. */
async function requestReset(
  port: PasswordResetPort,
  email = "person@example.test",
  settleMs = 0,
  recorder?: FocusRecorder
): Promise<ReactTestRenderer> {
  const tree = recorder
    ? await renderWithFocus({ ...baseProps, passwordReset: port }, recorder)
    : await render({ ...baseProps, passwordReset: port });

  await goToPassword(tree);
  await act(async () => {
    button(tree, "Forgot password?")?.props.onClick();
  });
  await act(async () => {
    input(tree, "m1-auth-reset-email")?.props.onChange({ target: { value: email } });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-reset-form" })
      .props.onSubmit({ preventDefault() {} });
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    await flush();
  });

  return tree;
}

/** Renders the gate as if a reset link landed on the page with `token`. */
async function renderResetLink(
  token: string,
  port: PasswordResetPort = resetPort(),
  overrides: Partial<M1AuthGateProps> = {},
  recorder?: FocusRecorder
): Promise<{ tree: ReactTestRenderer; replaced: unknown[][] }> {
  const replaced: unknown[][] = [];
  (globalThis as { window?: unknown }).window = {
    location: {
      href: `https://app.test/?reset-password=${token}`,
      search: `?reset-password=${token}`
    },
    history: {
      state: null,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      }
    }
  };

  const props = { ...baseProps, passwordReset: port, ...overrides };
  const tree = recorder ? await renderWithFocus(props, recorder) : await render(props);
  return { tree, replaced };
}

test("loading restores the session with a labeled form-shaped skeleton", async () => {
  const tree = await render({ ...baseProps, status: "loading" });

  const root = tree.root.findByProps({ "data-testid": "m1-auth-state-loading" });
  expect(root.props["data-m1-app"]).toBeTruthy();
  expect(text(tree)).toContain("Restoring your session");
  expect(text(tree)).not.toContain("animate-spin");
  expect(tree.root.findAllByProps({ role: "status" })).toHaveLength(1);
  expect(tree.root.findAllByType("input")).toHaveLength(0);
  expect(tree.root.findAllByType("button")).toHaveLength(0);

  await act(async () => {
    tree.unmount();
  });
});

/**
 * Walks the form the way a person does: an email first, then the password it
 * belongs to. A call with no email submits an empty address; a call on the
 * create screen starts at the password.
 */
async function submitSignIn(
  tree: ReactTestRenderer,
  values: { readonly email?: string; readonly name?: string; readonly password?: string } = {}
): Promise<void> {
  const fill = async (field: string, value: string): Promise<void> => {
    await act(async () => {
      input(tree, `m1-auth-${field}`)?.props.onChange({ target: { value } });
    });
  };
  const submitForm = async (): Promise<void> => {
    await act(async () => {
      tree.root
        .findByProps({ "data-testid": "m1-auth-form" })
        .props.onSubmit({ preventDefault() {} });
    });
  };

  if (input(tree, "m1-auth-email")) {
    if (values.email !== undefined) await fill("email", values.email);
    await submitForm();
  }
  if (!input(tree, "m1-auth-password")) return;
  if (values.name !== undefined) await fill("name", values.name);
  if (values.password !== undefined) await fill("password", values.password);
  await submitForm();
}

test("a missing email is announced and focuses the email field, not the alert", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(baseProps, recorder);

  await submitSignIn(tree);

  const error = tree.root.findByProps({ id: "m1-auth-error" });
  // A field owns this failure, and the field describes it. An `alert` role on
  // the same node would announce it a second time, from outside the field the
  // user is in.
  expect(error.props.role).toBeUndefined();
  // The row is a programmatic announcement target, never a tab stop, so Tab
  // from the focused field reaches the next field instead of this paragraph.
  expect(error.props.tabIndex).toBe(-1);

  const email = tree.root.findAllByType("input").find((node) => node.props.id === "m1-auth-email");
  expect(email?.props["aria-invalid"]).toBe(true);
  expect(email?.props["aria-describedby"]).toBe("m1-auth-error");
  expect(recorder.focused).toEqual(["m1-auth-email"]);

  await act(async () => {
    tree.unmount();
  });
});

test("a form-level server failure alerts, takes focus, and describes no field", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(
    {
      ...baseProps,
      onSignIn: async () => {
        throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD");
      }
    },
    recorder
  );

  await submitSignIn(tree, { email: "person@example.test", password: "a-long-enough-password" });

  const error = tree.root.findByProps({ id: "m1-auth-error" });
  // No field owns it, so the row is the announcement and the focus target.
  expect(error.props.role).toBe("alert");
  expect(error.props.tabIndex).toBe(-1);
  expect(text(tree)).toContain("Email or password is incorrect.");
  // The password field takes focus when the second question opens; the alert
  // row takes it when the answer is rejected.
  expect(recorder.focused.at(-1)).toBe("m1-auth-error");

  // Every field is clean: none claims the failure as its own description.
  for (const node of tree.root.findAllByType("input")) {
    expect(node.props["aria-describedby"] ?? "").not.toContain("m1-auth-error");
    expect(node.props["aria-invalid"]).toBeUndefined();
  }

  await act(async () => {
    tree.unmount();
  });
});

test("a repeated identical error moves focus back to its field", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(baseProps, recorder);

  await submitSignIn(tree);
  expect(recorder.focused).toEqual(["m1-auth-email"]);

  // The same failure twice. The second submit produces the same message, but
  // the nonce still moves focus, so a user who tabbed away is taken back to
  // the field that needs fixing.
  await act(async () => {
    tree.root.findAllByType("input")[0]?.props.onChange({ target: { value: "" } });
  });
  await submitSignIn(tree);
  expect(recorder.focused).toEqual(["m1-auth-email", "m1-auth-email"]);

  await act(async () => {
    tree.unmount();
  });
});

test("a short sign-up password focuses the password field, not the alert", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(
    { ...baseProps, initialStep: "create", initialEmail: "person@example.test" },
    recorder
  );

  // The name is valid; only the password is too short.
  await submitSignIn(tree, { name: "Ada", password: "short" });

  expect(text(tree)).toContain("Use a password of at least 12 characters.");
  expect(recorder.focused).toEqual(["m1-auth-password"]);
  expect(
    tree.root.findAllByType("input").find((node) => node.props.id === "m1-auth-password")?.props[
      "aria-invalid"
    ]
  ).toBe(true);

  await act(async () => {
    tree.unmount();
  });
});

test("a missing sign-up name focuses the name field", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(
    { ...baseProps, initialStep: "create", initialEmail: "person@example.test" },
    recorder
  );

  await submitSignIn(tree, { password: "a-long-enough-password" });

  expect(text(tree)).toContain("Enter your name.");
  expect(recorder.focused.at(-1)).toBe("m1-auth-name");

  await act(async () => {
    tree.unmount();
  });
});

test("only the field an error belongs to is described by the error row", async () => {
  const describedBy = (tree: ReactTestRenderer, id: string): string | undefined =>
    tree.root.findAllByType("input").find((node) => node.props.id === id)?.props[
      "aria-describedby"
    ];

  // An email error describes the email on the address step.
  const address = await render(baseProps);
  await submitSignIn(address);
  expect(describedBy(address, "m1-auth-email")).toBe("m1-auth-error");

  // A name error moves the description with it on the create step.
  const create = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "person@example.test"
  });
  await submitSignIn(create, { password: "a-long-enough-password" });
  // The account chip is part of every second-step field's description.
  expect(describedBy(create, "m1-auth-name")).toBe("m1-auth-error m1-auth-email-chip");
  expect(describedBy(create, "m1-auth-password")).toContain("m1-auth-email-chip");
  expect(describedBy(create, "m1-auth-password")).not.toContain("m1-auth-error");

  // A password error does the same. The hint keeps its own description.
  await submitSignIn(create, { name: "Ada", password: "short" });
  expect(describedBy(create, "m1-auth-name")).toBe("m1-auth-email-chip");
  expect(describedBy(create, "m1-auth-password")).toContain("m1-auth-error");
  expect(describedBy(create, "m1-auth-password")).toContain("m1-auth-password-hint");
  expect(describedBy(create, "m1-auth-password")).toContain("m1-auth-email-chip");

  await act(async () => {
    address.unmount();
    create.unmount();
  });
});

test("going back to the address drops the description from every field", async () => {
  const tree = await render(baseProps);

  await goToPassword(tree);
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
  });
  expect(input(tree, "m1-auth-password")?.props["aria-describedby"]).toBe(
    "m1-auth-error m1-auth-email-chip"
  );

  await act(async () => {
    button(tree, "Back to email")?.props.onClick();
  });

  expect(input(tree, "m1-auth-email")?.props["aria-describedby"]).toBeUndefined();
  expect(text(tree)).not.toContain("Enter your password.");

  await act(async () => {
    tree.unmount();
  });
});

test("native waiting drops the disabled primary and promotes the browser", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      state: "waiting",
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device"
    })
  });

  expect(
    tree.root
      .findAllByType("button")
      .some((button) => button.props["aria-label"] === "Continue in browser")
  ).toBe(false);

  const open = tree.root
    .findAllByType("a")
    .find((node) => node.props["aria-label"] === "Open the sign-in page");
  expect(open).toBeDefined();
  expect(open?.props.href).toBe("https://app.cottage.abhigya.ai/device");
  expect(text(tree)).toContain("Approve this device");
  expect(text(tree)).toContain("Your code");
  expect(text(tree)).toContain("Enter this code on the sign-in page.");
  expect(text(tree)).toContain("Waiting for approval");
  expect(tree.root.findByProps({ "data-testid": "m1-native-user-code" }).props.children).toBe(
    "ABCD-EFGH"
  );

  await act(async () => {
    tree.unmount();
  });
});

test("native beginning shows progress and a way back", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({ state: "beginning" })
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-progress-line" })).toHaveLength(1);
  expect(text(tree)).not.toContain("animate-spin");
  expect(text(tree)).toContain("Opening your browser");
  expect(
    tree.root
      .findAllByType("button")
      .some((node) => node.props["aria-label"] === "Cancel device sign-in")
  ).toBe(true);

  await act(async () => {
    tree.unmount();
  });
});

test("native idle explains the fallback before it starts", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native()
  });

  expect(text(tree)).toContain("Sign in");
  // The device grant waits behind the disclosure; it is not an eighth control.
  expect(button(tree, "Use a device code")).toBeUndefined();
  expect(button(tree, "Trouble signing in?")).toBeDefined();
  expect(text(tree)).toContain("Continue with Google");
  expect(text(tree)).not.toContain("What happens next");

  await act(async () => {
    tree.unmount();
  });
});

test("the password reveal keeps the value, the field type, and never submits", async () => {
  const tree = await render(baseProps);
  await goToPassword(tree);

  const password = () =>
    tree.root.findAllByType("input").find((node) => node.props.id === "m1-auth-password");

  expect(password()?.props.type).toBe("password");

  const toggle = tree.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Show password");
  expect(toggle?.props["aria-pressed"]).toBe(false);
  expect(toggle?.props.type).toBe("button");

  await act(async () => {
    password()?.props.onChange({ target: { value: "correct horse battery staple" } });
  });
  await act(async () => {
    toggle?.props.onClick();
  });

  expect(password()?.props.type).toBe("text");
  expect(password()?.props.value).toBe("correct horse battery staple");
  expect(tree.root.findAllByProps({ role: "alert" })).toHaveLength(0);

  const hide = tree.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Hide password");
  expect(hide?.props["aria-pressed"]).toBe(true);

  await act(async () => {
    tree.unmount();
  });
});

test("the password reveal carries its name as text, not only as a label", async () => {
  /*
   * A control that carries `aria-pressed` loses its `aria-label` in the
   * Android WebView's accessibility tree, leaving the node unnamed. Text
   * inside the button still reaches that tree, so the toggle keeps a
   * visually hidden copy of its name, and that name follows the state.
   */
  const hiddenName = (control: ReactTestInstance): string =>
    control
      .findAll(
        (node) => node.type === "span" && String(node.props.className ?? "").includes("m1-sr-only")
      )
      .map((node) => node.children.filter((child) => typeof child === "string").join(""))
      .join(" ")
      .trim();

  const tree = await render(baseProps);
  await goToPassword(tree);

  const reveal = () =>
    tree.root
      .findAllByType("button")
      .find(
        (node) =>
          node.props["aria-label"] === "Show password" ||
          node.props["aria-label"] === "Hide password"
      );
  const toggle = reveal();
  expect(toggle?.props["aria-pressed"]).toBe(false);
  expect(hiddenName(toggle!)).toBe("Show password");

  await act(async () => {
    toggle?.props.onClick();
  });

  const hide = reveal();
  expect(hide?.props["aria-pressed"]).toBe(true);
  expect(hiddenName(hide!)).toBe("Hide password");

  await act(async () => {
    tree.unmount();
  });
});

test("the password rule appears only on create and the reset link only on sign-in", async () => {
  const address = await render(baseProps);
  expect(text(address)).not.toContain("At least 12 characters.");
  expect(button(address, "Forgot password?")).toBeUndefined();

  const passwordStep = await render(baseProps);
  await goToPassword(passwordStep);
  expect(text(passwordStep)).toContain("Enter your password");
  expect(button(passwordStep, "Forgot password?")).toBeDefined();
  expect(text(passwordStep)).not.toContain("At least 12 characters.");

  const create = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "person@example.test"
  });
  expect(text(create)).toContain("Create your account");
  expect(text(create)).toContain("At least 12 characters.");
  expect(button(create, "Forgot password?")).toBeUndefined();

  await act(async () => {
    address.unmount();
    passwordStep.unmount();
    create.unmount();
  });
});

test("the reset link opens an email form inside the gate, not a route", async () => {
  const tree = await render({ ...baseProps, passwordReset: resetPort() });
  await goToPassword(tree);

  await act(async () => {
    button(tree, "Forgot password?")?.props.onClick();
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-request" })).toHaveLength(
    1
  );
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-form" })).toHaveLength(0);
  expect(input(tree, "m1-auth-reset-email")).toBeDefined();
  expect(
    tree.root.findAllByType("a").some((node) => String(node.props.href).includes("reset"))
  ).toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("submitting an address shows the neutral confirmation", async () => {
  const calls: string[] = [];
  const tree = await requestReset(
    resetPort({
      requestPasswordReset: async ({ email }) => {
        calls.push(email);
      }
    })
  );

  expect(calls).toEqual(["person@example.test"]);
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-sent" })).toHaveLength(1);
  expect(text(tree)).toContain(RESET_SENT_COPY);

  await act(async () => {
    tree.unmount();
  });
});

test("a backend error renders the same state as a normal send", async () => {
  const normal = await requestReset(resetPort());
  const normalText = text(normal);

  const failed = await requestReset(
    resetPort({
      requestPasswordReset: async () => {
        throw new PasswordResetFailure("unknown", 400);
      }
    })
  );

  expect(normalText).toBe(text(failed));
  expect(normalText).toContain(RESET_SENT_COPY);

  await act(async () => {
    normal.unmount();
    failed.unmount();
  });
});

test("an immediate 200 and a 200 delayed by the mailer render the same state", async () => {
  const immediate = await requestReset(resetPort());
  const delayed = await requestReset(
    resetPort({
      requestPasswordReset: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }),
    "person@example.test",
    60
  );

  expect(text(immediate)).toBe(text(delayed));

  await act(async () => {
    immediate.unmount();
    delayed.unmount();
  });
});

test("a 429 keeps the existing rate-limit copy and the form", async () => {
  const recorder = focusRecorder();
  const tree = await requestReset(
    resetPort({
      requestPasswordReset: async () => {
        throw new PasswordResetFailure("RATE_LIMITED", 429);
      }
    }),
    "person@example.test",
    0,
    recorder
  );

  expect(text(tree)).toContain("Too many attempts. Wait a moment and try again.");
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-request" })).toHaveLength(
    1
  );
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-sent" })).toHaveLength(0);

  const error = tree.root.findByProps({ id: "m1-auth-reset-error" });
  expect(error.props.role).toBe("alert");
  expect(error.props.tabIndex).toBe(-1);
  // A rate limit is a request failure, not a bad address: no field owns it, so
  // no field describes it and the alert is the focus target.
  expect(input(tree, "m1-auth-reset-email")?.props["aria-describedby"]).toBeUndefined();
  expect(input(tree, "m1-auth-reset-email")?.props["aria-invalid"]).toBeUndefined();
  expect(recorder.focused.at(-1)).toBe("m1-auth-reset-error");

  await act(async () => {
    tree.unmount();
  });
});

test("an empty password-reset address focuses the email field", async () => {
  const recorder = focusRecorder();
  const tree = await requestReset(resetPort(), "", 0, recorder);

  expect(text(tree)).toContain("Enter your email address.");
  expect(recorder.focused.at(-1)).toBe("m1-auth-reset-email");
  expect(input(tree, "m1-auth-reset-email")?.props["aria-describedby"]).toBe("m1-auth-reset-error");

  await act(async () => {
    tree.unmount();
  });
});

test("an empty address is a field error the field points at", async () => {
  const tree = await requestReset(resetPort(), "");

  const error = tree.root.findByProps({ id: "m1-auth-reset-error" });
  // The field describes the row, so the row itself is not a second alert.
  expect(error.props.role).toBeUndefined();
  expect(error.props.tabIndex).toBe(-1);
  expect(text(tree)).toContain("Enter your email address.");
  expect(input(tree, "m1-auth-reset-email")?.props["aria-invalid"]).toBe(true);
  expect(input(tree, "m1-auth-reset-email")?.props["aria-describedby"]).toBe("m1-auth-reset-error");
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-sent" })).toHaveLength(0);

  await act(async () => {
    tree.unmount();
  });
});

test("no backend message text reaches the DOM", async () => {
  const leaked = "Key (email)=(person@example.test) already exists";
  const tree = await requestReset(
    resetPort({
      requestPasswordReset: async () => {
        throw new Error(leaked);
      }
    })
  );

  expect(text(tree)).not.toContain("Key (email)");
  expect(text(tree)).not.toContain(leaked);
  expect(text(tree)).toContain(RESET_SENT_COPY);

  await act(async () => {
    tree.unmount();
  });
});

test("a service without reset mail says so instead of pretending to send", async () => {
  const tree = await requestReset(
    resetPort({
      requestPasswordReset: async () => {
        throw new PasswordResetFailure("RESET_PASSWORD_DISABLED", 400);
      }
    })
  );

  expect(
    tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-unavailable" })
  ).toHaveLength(1);
  expect(text(tree)).toContain("Password reset isn't available");
  expect(text(tree)).not.toContain(RESET_SENT_COPY);

  await act(async () => {
    tree.unmount();
  });
});

test("a reset link opens the new-password state and keeps the token until the flow ends", async () => {
  const { tree, replaced } = await renderResetLink("token-123");

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-complete" })).toHaveLength(
    1
  );
  // Still in the address bar: a reload after a transient failure can retry.
  expect(replaced).toHaveLength(0);

  await act(async () => {
    button(tree, "Back to sign in")?.props.onClick();
  });
  expect(replaced).toHaveLength(1);
  expect(replaced[0]?.[2]).toBe("/");

  await act(async () => {
    tree.unmount();
  });
});

test("a reset link wins over verify-email, unentitled and unavailable", async () => {
  for (const status of ["verify-email", "unentitled", "unavailable"] as const) {
    const { tree } = await renderResetLink("token-123", resetPort(), { status });

    expect(
      tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-complete" })
    ).toHaveLength(1);
    expect(tree.root.findAllByProps({ "data-testid": `m1-auth-state-${status}` })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  }
});

test("a reset link waits for the loading gate, then renders", async () => {
  const { tree } = await renderResetLink("token-123", resetPort(), { status: "loading" });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-loading" })).toHaveLength(1);

  await act(async () => {
    tree.update(<M1AuthGate {...baseProps} passwordReset={resetPort()} status="signed-out" />);
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-complete" })).toHaveLength(
    1
  );

  await act(async () => {
    tree.unmount();
  });
});

test("the native shell hands the reset link back without consuming it", async () => {
  const { tree, replaced } = await renderResetLink("token-123", resetPort(), {
    nativeSignIn: native()
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-native" })).toHaveLength(1);
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-native" })).toHaveLength(0);
  expect(text(tree)).toContain("Open the link from your email in a browser");
  // The token stays in the URL for the handoff.
  expect(replaced).toHaveLength(0);

  await act(async () => {
    tree.unmount();
  });
});

test("a stalled send can be cancelled from the reset form", async () => {
  let release: (() => void) | null = null;
  const tree = await render({
    ...baseProps,
    passwordReset: resetPort({
      requestPasswordReset: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    })
  });

  await goToPassword(tree);
  await act(async () => {
    button(tree, "Forgot password?")?.props.onClick();
  });
  await act(async () => {
    input(tree, "m1-auth-reset-email")?.props.onChange({
      target: { value: "person@example.test" }
    });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-reset-form" })
      .props.onSubmit({ preventDefault() {} });
  });

  const back = button(tree, "Back to sign in");
  expect(back?.props.disabled).toBeUndefined();

  await act(async () => {
    back?.props.onClick();
    release?.();
    await flush();
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);

  await act(async () => {
    tree.unmount();
  });
});

test("a malformed address is rejected instead of looking like a send", async () => {
  for (const bad of ["a@b@c", "a@b", "a b@example.test", "@example.test", "a@"]) {
    const tree = await requestReset(resetPort(), bad);

    expect(text(tree)).toContain("Enter a valid email address.");
    expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-sent" })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  }
});

test("the new password must meet the 12-character rule and match its confirmation", async () => {
  const sent: Array<{ token: string; newPassword: string }> = [];
  const { tree, replaced } = await renderResetLink(
    "token-123",
    resetPort({
      resetPassword: async (next) => {
        sent.push(next);
      }
    })
  );

  const submit = async (): Promise<void> => {
    await act(async () => {
      tree.root
        .findByProps({ "data-testid": "m1-auth-reset-complete-form" })
        .props.onSubmit({ preventDefault() {} });
      await flush();
    });
  };

  await act(async () => {
    input(tree, "m1-auth-reset-password")?.props.onChange({ target: { value: "short" } });
  });
  await submit();
  expect(text(tree)).toContain("Use a password of at least 12 characters.");
  expect(sent).toEqual([]);

  await act(async () => {
    input(tree, "m1-auth-reset-password")?.props.onChange({
      target: { value: "a-long-enough-password" }
    });
    input(tree, "m1-auth-reset-confirm")?.props.onChange({ target: { value: "something-else" } });
  });
  await submit();
  expect(text(tree)).toContain("Passwords don't match.");
  expect(sent).toEqual([]);

  await act(async () => {
    input(tree, "m1-auth-reset-confirm")?.props.onChange({
      target: { value: "a-long-enough-password" }
    });
  });
  await submit();

  expect(sent).toEqual([{ token: "token-123", newPassword: "a-long-enough-password" }]);
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-done" })).toHaveLength(1);
  expect(text(tree)).toContain("Sign in with your new password.");
  // A spent token is removed from the address bar.
  expect(replaced).toHaveLength(1);

  await act(async () => {
    tree.unmount();
  });
});

test("reset password errors focus the field they are about and describe only it", async () => {
  const recorder = focusRecorder();
  const { tree } = await renderResetLink("token-123", resetPort(), {}, recorder);

  const submit = async (): Promise<void> => {
    await act(async () => {
      tree.root
        .findByProps({ "data-testid": "m1-auth-reset-complete-form" })
        .props.onSubmit({ preventDefault() {} });
      await flush();
    });
  };

  const describedBy = (id: string): string | undefined =>
    input(tree, id)?.props["aria-describedby"];
  const invalid = (id: string): boolean | undefined => input(tree, id)?.props["aria-invalid"];

  await act(async () => {
    input(tree, "m1-auth-reset-password")?.props.onChange({ target: { value: "short" } });
  });
  await submit();

  // A short password is the password's problem: focusing the confirmation must
  // not announce it.
  expect(recorder.focused.at(-1)).toBe("m1-auth-reset-password");
  expect(describedBy("m1-auth-reset-password")).toContain("m1-auth-reset-error");
  expect(describedBy("m1-auth-reset-password")).toContain("m1-auth-reset-password-hint");
  expect(describedBy("m1-auth-reset-confirm")).toBeUndefined();
  expect(invalid("m1-auth-reset-password")).toBe(true);
  expect(invalid("m1-auth-reset-confirm")).toBeUndefined();

  await act(async () => {
    input(tree, "m1-auth-reset-password")?.props.onChange({
      target: { value: "a-long-enough-password" }
    });
    input(tree, "m1-auth-reset-confirm")?.props.onChange({ target: { value: "something-else" } });
  });
  await submit();

  // A mismatch is the confirmation's problem, and the description moves with it.
  expect(recorder.focused.at(-1)).toBe("m1-auth-reset-confirm");
  expect(describedBy("m1-auth-reset-password")).not.toContain("m1-auth-reset-error");
  expect(describedBy("m1-auth-reset-confirm")).toBe("m1-auth-reset-error");

  // The row stays out of the tab order, so Tab from the focused field reaches
  // the submit button rather than the error paragraph.
  expect(tree.root.findByProps({ id: "m1-auth-reset-error" }).props.tabIndex).toBe(-1);

  await act(async () => {
    tree.unmount();
  });
});

test("a spent reset token is reported and offers a new link", async () => {
  const { tree, replaced } = await renderResetLink(
    "spent-token",
    resetPort({
      resetPassword: async () => {
        throw new PasswordResetFailure("INVALID_TOKEN", 400);
      }
    })
  );

  await act(async () => {
    input(tree, "m1-auth-reset-password")?.props.onChange({
      target: { value: "a-long-enough-password" }
    });
    input(tree, "m1-auth-reset-confirm")?.props.onChange({
      target: { value: "a-long-enough-password" }
    });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-reset-complete-form" })
      .props.onSubmit({ preventDefault() {} });
    await flush();
  });

  expect(text(tree)).toContain("This reset link is invalid or has expired. Request a new one.");
  // A rejected token can never be retried, so it leaves the address bar.
  expect(replaced).toHaveLength(1);

  await act(async () => {
    button(tree, "Request a new link")?.props.onClick();
  });
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-reset-request" })).toHaveLength(
    1
  );

  await act(async () => {
    tree.unmount();
  });
});

test("sign-in renders the split threshold with a 420 form column", async () => {
  const tree = await render(baseProps);

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-brand-panel" })).toHaveLength(1);
  expect(text(tree)).toContain(
    "Your words are encrypted before they leave this device. We can't read them, train on them or sell them."
  );
  expect(text(tree)).not.toContain("Welcome back");
  const column = tree.root.find(
    (node) =>
      typeof node.props.className === "string" && node.props.className.includes("max-w-[26.25rem]")
  );
  expect(column).toBeDefined();
  expect(column.findAllByProps({ "data-testid": "m1-auth-form" })).toHaveLength(1);

  await act(async () => {
    tree.unmount();
  });
});

function googlePort(overrides: Partial<GoogleSignInPort> = {}): GoogleSignInPort {
  return {
    begin: async () => {},
    ...overrides
  };
}

function nodeText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (value !== null && typeof value === "object" && "children" in value) {
    return nodeText((value as { readonly children?: unknown }).children);
  }
  return "";
}

/**
 * The Google button's accessible name is its visible label, so it is found by
 * text. It matches while pending too ("Opening Google…"), which is the point of
 * dropping the stale `aria-label`.
 */
function googleButton(tree: ReactTestRenderer) {
  return tree.root.findAllByType("button").find((node) => nodeText(node).includes("Google"));
}

function buttonIndexByLabel(tree: ReactTestRenderer, label: string): number {
  return tree.root.findAllByType("button").findIndex((node) => node.props["aria-label"] === label);
}

test("the gate offers Google below the email action on the first screen", async () => {
  const tree = await render({ ...baseProps, googleSignIn: googlePort() });

  const google = googleButton(tree);
  expect(google).toBeDefined();
  // A plain button, so Enter in the email field submits the form instead.
  expect(google?.props.type).toBe("button");
  expect(google?.props.disabled).toBe(false);
  // The visible label is the accessible name; nothing duplicates it.
  expect(google?.props["aria-label"]).toBeUndefined();
  expect(nodeText(google)).toBe("Continue with Google");

  const googleIndex = tree.root
    .findAllByType("button")
    .findIndex((node) => nodeText(node).includes("Google"));
  // Continue is the primary action; Google follows it.
  expect(buttonIndexByLabel(tree, "Continue")).toBeLessThan(googleIndex);

  // Outside the form entirely: the form's own submit is the only submit target.
  const form = tree.root.findByProps({ "data-testid": "m1-auth-form" });
  expect(form.findAllByType("button").some((node) => nodeText(node).includes("Google"))).toBe(
    false
  );

  // The password question carries one door only.
  await goToPassword(tree);
  expect(googleButton(tree)).toBeUndefined();

  await act(async () => {
    tree.unmount();
  });
});

test("leaving the first screen clears a Google failure line", async () => {
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: async () => {
        throw new Error("no");
      }
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });
  expect(text(tree)).toContain(SOCIAL_FAILED_MESSAGE);

  await goToPassword(tree);

  expect(text(tree)).not.toContain(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("the first screen has no account tabs", async () => {
  const tree = await render(baseProps);

  expect(tree.root.findAllByProps({ "aria-current": "true" })).toHaveLength(0);
  expect(button(tree, "Switch to sign-in")).toBeUndefined();
  expect(button(tree, "Switch to sign-up")).toBeUndefined();
  expect(text(tree)).not.toContain("Create account");

  await act(async () => {
    tree.unmount();
  });
});

test("a deployment without Google says so instead of asking for a retry", async () => {
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: async () => {
        throw new SocialUnavailableFailure();
      }
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });

  expect(text(tree)).toContain(SOCIAL_UNAVAILABLE_MESSAGE);
  expect(text(tree)).not.toContain(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a failed start clears the form's error target as well as its copy", async () => {
  const tree = await render({ ...baseProps, googleSignIn: googlePort() });

  // Fail the email form as a field error first, so the target is not "form".
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
    await flush();
  });
  expect(text(tree)).toContain("Enter your email address.");
  expect(input(tree, "m1-auth-email")?.props["aria-invalid"]).toBe(true);

  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });

  // Starting another route drops the stale row and stops the email field from
  // claiming to be invalid.
  expect(text(tree)).not.toContain("Enter your email address.");
  expect(input(tree, "m1-auth-email")?.props["aria-invalid"]).toBeUndefined();

  await act(async () => {
    tree.unmount();
  });
});

test("a Google failure is one neutral line outside the form's error region", async () => {
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: async () => {
        throw new Error("provider rejected: account_not_linked for person@example.test");
      }
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });

  const rendered = text(tree);
  expect(rendered).toContain(SOCIAL_FAILED_MESSAGE);
  // No backend text ever reaches the DOM.
  expect(rendered).not.toContain("account_not_linked");
  expect(rendered).not.toContain("person@example.test");
  // The email form's own error row and its focus target stay untouched.
  expect(tree.root.findAllByProps({ id: "m1-auth-error" })).toHaveLength(0);

  await act(async () => {
    tree.unmount();
  });
});

test("the Google handoff becomes a wait card and cannot start twice", async () => {
  let settle!: () => void;
  let starts = 0;
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: () => {
        starts += 1;
        return new Promise<void>((resolve) => {
          settle = resolve;
        });
      }
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
  });

  expect(starts).toBe(1);
  // The label swap is gone: the row is a status card, and its Cancel replaces
  // the button that started the leg.
  expect(googleButton(tree)).toBeUndefined();
  expect(text(tree)).toContain("Finish in your browser");
  expect(text(tree)).toContain("Your browser is open. Come back here when you approve.");
  const cancel = button(tree, "Cancel Google sign-in");
  expect(cancel?.props.className).toContain("h-11");

  await act(async () => {
    settle();
  });
  expect(googleButton(tree)?.props.disabled).toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("the native gate keeps one primary action and puts the device grant behind trouble", async () => {
  const tree = await render({ ...baseProps, nativeSignIn: native() });

  expect(googleButton(tree)).toBeDefined();
  expect(text(tree)).toContain("Continue with Google");
  expect(button(tree, "Use a device code")).toBeUndefined();

  await act(async () => {
    button(tree, "Trouble signing in?")?.props.onClick();
  });
  expect(button(tree, "Use a device code")).toBeDefined();

  await act(async () => {
    tree.unmount();
  });
});

test("the first screen has one filled action and one outline action", async () => {
  const tree = await render({ ...baseProps, googleSignIn: googlePort() });

  const primary = button(tree, "Continue");
  const google = googleButton(tree);
  expect(primary?.props.className).toContain("bg-m1-signal");
  expect(google?.props.className).toContain("border-m1-line-strong");
  expect(google?.props.className).not.toContain("bg-m1-signal");

  // One field, one primary action, Google, Trouble, and the legal row.
  expect(tree.root.findAllByType("input")).toHaveLength(1);
  expect(input(tree, "m1-auth-email")).toBeDefined();
  expect(input(tree, "m1-auth-password")).toBeUndefined();
  expect(input(tree, "m1-auth-name")).toBeUndefined();
  expect(button(tree, "Forgot password?")).toBeUndefined();
  expect(button(tree, "Show password")).toBeUndefined();
  expect(button(tree, "Continue")).toBeDefined();
  expect(googleButton(tree)).toBeDefined();
  expect(button(tree, "Trouble signing in?")).toBeDefined();
  expect(tree.root.findAllByType("a").map((node) => node.props.href)).toEqual([
    "https://cottage.abhigya.ai/terms",
    "https://cottage.abhigya.ai/privacy"
  ]);
  expect(text(tree)).not.toContain("Signing in");

  await act(async () => {
    tree.unmount();
  });
});

test("continue opens the password question for an existing account", async () => {
  const tree = await render(baseProps);

  await goToPassword(tree, "  Person@Example.test ");

  expect(text(tree)).toContain("Enter your password");
  const chip = tree.root.findByProps({ "data-testid": "m1-auth-email-chip" });
  expect(nodeText(chip)).toContain("Person@Example.test");
  const chipClass = String(chip.props.className ?? "");
  expect(chipClass).toContain("underline");
  expect(chipClass).not.toContain("bg-m1-surface-2");
  expect(chipClass).not.toContain("rounded-m1-sm");
  expect(chipClass).not.toContain("px-3");
  expect(chipClass).not.toContain("py-2");
  expect(chipClass).not.toContain("inline-flex");
  expect(input(tree, "m1-auth-email")).toBeUndefined();
  expect(input(tree, "m1-auth-password")).toBeDefined();
  expect(button(tree, "Forgot password?")).toBeDefined();
  // The alternate doors belong to the address screen only.
  expect(googleButton(tree)).toBeUndefined();

  await act(async () => {
    tree.unmount();
  });
});

test("invalid credentials offer create with the typed address prefilled", async () => {
  const tree = await render({
    ...baseProps,
    onSignIn: async () => {
      throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD");
    }
  });

  await submitSignIn(tree, {
    email: "person@example.test",
    password: "a-long-enough-password"
  });

  expect(text(tree)).toContain("Email or password is incorrect.");
  const create = button(tree, "Create an account instead");
  expect(create).toBeDefined();

  await act(async () => {
    create?.props.onClick();
  });

  expect(text(tree)).toContain("Create your account");
  expect(text(tree)).not.toContain("Welcome back");
  expect(nodeText(tree.root.findByProps({ "data-testid": "m1-auth-email-chip" }))).toContain(
    "person@example.test"
  );
  expect(text(tree)).not.toContain("Email or password is incorrect.");
  expect(input(tree, "m1-auth-name")).toBeDefined();

  await act(async () => {
    tree.unmount();
  });
});

test("the create question submits a sign-up with the address already typed", async () => {
  const calls: Array<{ email: string; name: string }> = [];
  const tree = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "person@example.test",
    onSignUp: async (input) => {
      calls.push({ email: input.email, name: input.name });
    }
  });

  await submitSignIn(tree, { name: "Ada", password: "a-long-enough-password" });

  expect(calls).toEqual([{ email: "person@example.test", name: "Ada" }]);

  await act(async () => {
    tree.unmount();
  });
});

test("a device code is reachable behind trouble and starts the existing grant", async () => {
  let begun = 0;
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onBegin: async () => {
        begun += 1;
      }
    })
  });

  const trouble = button(tree, "Trouble signing in?");
  expect(trouble?.props["aria-expanded"]).toBe(false);
  expect(trouble?.props["aria-controls"]).toBeUndefined();

  await act(async () => {
    trouble?.props.onClick();
  });
  expect(button(tree, "Trouble signing in?")?.props["aria-expanded"]).toBe(true);
  expect(button(tree, "Trouble signing in?")?.props["aria-controls"]).toBe("m1-auth-trouble");

  await act(async () => {
    button(tree, "Use a device code")?.props.onClick();
    await flush();
  });

  expect(begun).toBe(1);
  expect(text(tree)).toContain("Password reset completes in the browser.");

  await act(async () => {
    tree.unmount();
  });
});

test("each step focuses its first unanswered control", async () => {
  const recorder = focusRecorder();
  const tree = await renderWithFocus(
    {
      ...baseProps,
      onSignIn: async () => {
        throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD");
      }
    },
    recorder
  );

  await goToPassword(tree);
  expect(recorder.focused.at(-1)).toBe("m1-auth-password");

  await act(async () => {
    button(tree, "Back to email")?.props.onClick();
  });
  expect(recorder.focused.at(-1)).toBe("m1-auth-email");

  await goToPassword(tree);
  await act(async () => {
    input(tree, "m1-auth-password")?.props.onChange({ target: { value: "wrong-password" } });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
    await flush();
  });
  await act(async () => {
    button(tree, "Create an account instead")?.props.onClick();
  });
  expect(recorder.focused.at(-1)).toBe("m1-auth-name");

  await act(async () => {
    tree.unmount();
  });
});

test("create is offered only after a generic credential failure", async () => {
  const before = await render(baseProps);
  await goToPassword(before);
  expect(button(before, "Create an account instead")).toBeUndefined();

  const network = await render({
    ...baseProps,
    onSignIn: async () => {
      throw new AuthFailure("network");
    }
  });
  await submitSignIn(network, {
    email: "person@example.test",
    password: "a-long-enough-password"
  });
  expect(text(network)).toContain("Could not reach the sign-in service. Try again.");
  expect(button(network, "Create an account instead")).toBeUndefined();

  const invalid = await render({
    ...baseProps,
    onSignIn: async () => {
      throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD");
    }
  });
  await submitSignIn(invalid, {
    email: "person@example.test",
    password: "a-long-enough-password"
  });
  expect(button(invalid, "Create an account instead")).toBeDefined();

  await act(async () => {
    before.unmount();
    network.unmount();
    invalid.unmount();
  });
});

test("an address the service would reject is caught before it leaves the gate", async () => {
  let calls = 0;
  const tree = await render({
    ...baseProps,
    onSignIn: async () => {
      calls += 1;
    }
  });

  await submitSignIn(tree, { email: "a@b" });

  expect(calls).toBe(0);
  expect(text(tree)).toContain("Enter a valid email address.");
  expect(input(tree, "m1-auth-email")).toBeDefined();
  expect(input(tree, "m1-auth-password")).toBeUndefined();

  await act(async () => {
    tree.unmount();
  });
});

test("the Google failure sits above the form", async () => {
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: async () => {
        throw new Error("no");
      }
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });

  const rendered = text(tree);
  expect(rendered.indexOf(SOCIAL_FAILED_MESSAGE)).toBeLessThan(
    rendered.indexOf('"data-testid":"m1-auth-form"')
  );

  await act(async () => {
    tree.unmount();
  });
});

test("a cancelled Google attempt cannot paint over the next one", async () => {
  let rejectFirst!: (error: unknown) => void;
  let settleSecond!: () => void;
  let starts = 0;
  const tree = await render({
    ...baseProps,
    googleSignIn: googlePort({
      begin: () =>
        new Promise<void>((resolve, reject) => {
          starts += 1;
          if (starts === 1) rejectFirst = reject;
          else settleSecond = resolve;
        })
    })
  });

  await act(async () => {
    googleButton(tree)?.props.onClick();
  });
  await act(async () => {
    button(tree, "Cancel Google sign-in")?.props.onClick();
  });
  await act(async () => {
    googleButton(tree)?.props.onClick();
  });

  await act(async () => {
    rejectFirst(new Error("late failure"));
    await flush();
  });

  expect(text(tree)).not.toContain(SOCIAL_FAILED_MESSAGE);
  expect(text(tree)).toContain("Finish in your browser");

  await act(async () => {
    settleSecond();
    await flush();
  });
  expect(googleButton(tree)).toBeDefined();

  await act(async () => {
    tree.unmount();
  });
});

test("the unentitled gate offers plans when billing can open them", async () => {
  let opened = 0;
  const tree = await render({
    ...baseProps,
    status: "unentitled",
    onOpenPlans: () => {
      opened += 1;
    }
  });
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-unentitled" })).toHaveLength(1);
  const seePlans = tree.root.findByProps({ "data-testid": "m1-auth-plans" });
  act(() => seePlans.props.onClick());
  expect(opened).toBe(1);

  const without = await render({ ...baseProps, status: "unentitled" });
  expect(without.root.findAllByProps({ "data-testid": "m1-auth-plans" })).toHaveLength(0);
});

test("referral code sits behind a quiet optional disclosure with neutral copy", async () => {
  const tree = await render(baseProps);
  expect(button(tree, "Have a referral code?")).toBeDefined();
  expect(input(tree, "m1-auth-referral-code")).toBeUndefined();
  await act(async () => {
    button(tree, "Have a referral code?")?.props.onClick();
  });
  const field = input(tree, "m1-auth-referral-code");
  expect(field).toBeDefined();
  expect(field?.props.required).toBeUndefined();
  expect(field?.props.autoComplete).toBe("off");
  expect(field?.props.spellCheck).toBe(false);
  expect(text(tree)).toContain("Referral code");
  expect(text(tree)).toContain("You can add it after signing in too.");
  await act(async () => tree.unmount());
});

test("a captured referral code prefills the optional field", async () => {
  pendingReferralCode.store("FRIEND_42");
  const tree = await render(baseProps);
  expect(button(tree, "Have a referral code?")?.props["aria-expanded"]).toBe(true);
  expect(input(tree, "m1-auth-referral-code")?.props.value).toBe("FRIEND_42");
  await act(async () => tree.unmount());
});

test("a submitted code stays in memory, never storage, and never blocks signup", async () => {
  const writes: string[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: (key: string) => writes.push(key),
      removeItem: () => {}
    }
  });
  let seen: unknown = null;
  const tree = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "friend@example.test",
    onSignUp: async (value) => {
      seen = value;
    }
  });
  try {
    await act(async () => {
      input(tree, "m1-auth-email")?.props.onChange({
        target: { value: "friend@example.test" }
      });
      input(tree, "m1-auth-name")?.props.onChange({ target: { value: "Friend" } });
      input(tree, "m1-auth-password")?.props.onChange({
        target: { value: "a long enough password" }
      });
    });
    await act(async () => {
      button(tree, "Have a referral code?")?.props.onClick();
    });
    await act(async () => {
      input(tree, "m1-auth-referral-code")?.props.onChange({
        target: { value: " FRIEND_42 " }
      });
    });
    await act(async () => {
      tree.root.findByProps({ "data-testid": "m1-auth-form" }).props.onSubmit({
        preventDefault() {}
      });
    });
    expect(seen).toEqual({
      email: "friend@example.test",
      password: "a long enough password",
      name: "Friend"
    });
    expect(pendingReferralCode.peek()).toBe("FRIEND_42");
    expect(writes).toEqual([]);
  } finally {
    await act(async () => tree.unmount());
    if (descriptor === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", descriptor);
    }
  }
});

test("an invalid code does not block sign in", async () => {
  let calls = 0;
  const tree = await render({
    ...baseProps,
    onSignIn: async () => {
      calls += 1;
    }
  });
  await goToPassword(tree);
  await act(async () => {
    input(tree, "m1-auth-password")?.props.onChange({
      target: { value: "a long enough password" }
    });
  });
  await act(async () => {
    button(tree, "Have a referral code?")?.props.onClick();
  });
  await act(async () => {
    input(tree, "m1-auth-referral-code")?.props.onChange({
      target: { value: "not a valid code!!" }
    });
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-auth-form" }).props.onSubmit({
      preventDefault() {}
    });
  });
  expect(calls).toBe(1);
  expect(pendingReferralCode.peek()).toBeNull();
  await act(async () => tree.unmount());
});

test("a URL referral code reaches Google sign-in and stays in memory only", async () => {
  const original = Reflect.get(globalThis, "window");
  const replaced: unknown[][] = [];
  const originalHref = "http://localhost/?ref=URL_7&utm=x#section";
  const url = new URL(originalHref);
  const location = {
    href: originalHref,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash
  };
  Reflect.set(globalThis, "window", {
    location,
    history: {
      state: { from: "test" },
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
        if (typeof args[2] === "string") location.href = new URL(args[2], url.origin).href;
      }
    },
    localStorage: {
      setItem: () => {
        throw new Error("no storage");
      }
    }
  });
  try {
    const captured = captureReferralCodeFromUrl(location.search, location.pathname, location.hash);
    expect(captured).toBe("URL_7");
    expect(replaced).toEqual([[{ from: "test" }, "", "/?utm=x#section"]]);
    expect(replaced[0]?.[2]).not.toContain("URL_7");

    const seen: unknown[] = [];
    const tree = await render({
      ...baseProps,
      capturedReferralCode: captured,
      googleSignIn: {
        begin: async (options) => {
          seen.push(options);
        }
      }
    });
    expect(button(tree, "Have a referral code?")?.props["aria-expanded"]).toBe(true);
    expect(input(tree, "m1-auth-referral-code")?.props.value).toBe("URL_7");
    await act(async () => {
      googleButton(tree)?.props.onClick();
      await flush();
    });
    expect(seen).toEqual([{ referralCode: "URL_7" }]);
    expect(pendingReferralCode.peek()).toBe("URL_7");
    await act(async () => tree.unmount());
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, "window");
    else Reflect.set(globalThis, "window", original);
  }
});

test("a pasted referral code is kept before Google sign-in starts", async () => {
  const seen: unknown[] = [];
  const tree = await render({
    ...baseProps,
    googleSignIn: {
      begin: async (options) => {
        seen.push(options);
      }
    }
  });
  await act(async () => {
    button(tree, "Have a referral code?")?.props.onClick();
  });
  await act(async () => {
    input(tree, "m1-auth-referral-code")?.props.onChange({
      target: { value: " PASTE_9 " }
    });
  });
  await act(async () => {
    googleButton(tree)?.props.onClick();
    await flush();
  });
  expect(seen).toEqual([{ referralCode: "PASTE_9" }]);
  expect(pendingReferralCode.peek()).toBe("PASTE_9");
  await act(async () => tree.unmount());
});

test("a code captured after the gate mounts prefills an untouched field", async () => {
  const tree = await render(baseProps);
  await act(async () => {
    tree.update(<M1AuthGate {...baseProps} capturedReferralCode="LATE_1" />);
  });
  expect(button(tree, "Have a referral code?")?.props["aria-expanded"]).toBe(true);
  expect(input(tree, "m1-auth-referral-code")?.props.value).toBe("LATE_1");
  await act(async () => tree.unmount());
});
