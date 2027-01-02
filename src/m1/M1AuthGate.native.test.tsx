import { beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { PasswordResetFailure } from "@/adapters/better-auth/http";
import { AuthFailure } from "@/ports/auth";
import {
  NativePasswordFailure,
  type NativePasswordFailureCode
} from "@/adapters/native/m1PasswordSignIn";
import { NativeOAuthFailure } from "@/adapters/native/m1OAuthSignIn";
import { M1AuthGate, type M1AuthGateProps, type M1NativeSignInGate } from "./M1AuthGate";
import { pendingReferralCode } from "./referral/attribution";

beforeEach(() => {
  pendingReferralCode.clear();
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

/** Flushes the async resend chain before asserting its result. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function hostButton(tree: ReactTestRenderer, label: string) {
  const button = tree.root
    .findAllByType("button")
    .find((candidate) => candidate.props["aria-label"] === label);
  if (!button) throw new Error(`missing button ${label}`);
  return button;
}

/** The visible text under a test renderer node, without serializing props. */
function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node !== null && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return textOf(props?.children);
  }
  return "";
}

/** Finds a button by its visible text, for controls named by their label. */
function buttonByText(tree: ReactTestRenderer, text: string) {
  const button = tree.root
    .findAllByType("button")
    .find((candidate) => textOf(candidate.props.children).includes(text));
  if (!button) throw new Error(`missing button with text ${text}`);
  return button;
}

function field(tree: ReactTestRenderer, id: string) {
  return tree.root.findAllByType("input").find((input) => input.props.id === id) as
    | { props: Record<string, unknown> }
    | undefined;
}

async function fill(tree: ReactTestRenderer, id: string, value: string): Promise<void> {
  const input = field(tree, id);
  if (!input) throw new Error(`missing field ${id}`);
  await act(async () => {
    (input.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value }
    });
  });
}

async function submit(tree: ReactTestRenderer): Promise<void> {
  const form = tree.root.findByProps({ "data-testid": "m1-auth-form" });
  await act(async () => {
    (form.props.onSubmit as (event: { preventDefault(): void }) => void)({
      preventDefault() {}
    });
    await Promise.resolve();
  });
}

/** Types the address and continues to its password question. */
async function goToPassword(tree: ReactTestRenderer, email = "person@example.test"): Promise<void> {
  await fill(tree, "m1-auth-email", email);
  await submit(tree);
}

/** The whole password sign-in: address, continue, password, submit. */
async function signIn(
  tree: ReactTestRenderer,
  email = "person@example.test",
  password = "correct horse battery"
): Promise<void> {
  await goToPassword(tree, email);
  await fill(tree, "m1-auth-password", password);
  await submit(tree);
}

/** Opens the trouble disclosure, where the device fallback waits. */
async function openTrouble(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    hostButton(tree, "Trouble signing in?").props.onClick();
  });
}

async function update(tree: ReactTestRenderer, props: M1AuthGateProps): Promise<void> {
  await act(async () => {
    tree.update(<M1AuthGate {...props} />);
  });
}

async function submitReset(tree: ReactTestRenderer): Promise<void> {
  const form = tree.root.findByProps({ "data-testid": "m1-auth-reset-form" });
  await act(async () => {
    (form.props.onSubmit as (event: { preventDefault(): void }) => void)({
      preventDefault() {}
    });
    await Promise.resolve();
  });
}

async function unmount(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    tree.unmount();
  });
}

test("native mode opens email-first, one primary action, and keeps the device grant", async () => {
  const tree = await render({ ...baseProps, nativeSignIn: native() });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-native" }).length).toBe(1);
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-form" }).length).toBe(1);
  expect(field(tree, "m1-auth-email")).toBeDefined();
  expect(field(tree, "m1-auth-password")).toBeUndefined();
  expect(
    tree.root
      .findAllByType("button")
      .some((button) => button.props["aria-label"] === "Continue in browser")
  ).toBe(false);
  expect(hostButton(tree, "Continue")).toBeDefined();

  // Continue is the first action; Google follows it.
  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered.indexOf("Continue with Google")).toBeGreaterThan(rendered.indexOf("Continue"));

  // The device grant is one disclosure away, not an eighth control.
  expect(
    tree.root
      .findAllByType("button")
      .some((button) => button.props["aria-label"] === "Use a device code")
  ).toBe(false);
  await openTrouble(tree);
  expect(hostButton(tree, "Use a device code")).toBeDefined();

  await unmount(tree);
});

test("sign-in submits the trimmed email and the password", async () => {
  const calls: [string, string][] = [];
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async (email, password) => {
        calls.push([email, password]);
      }
    })
  });

  await signIn(tree, "  person@example.test ");

  expect(calls).toEqual([["person@example.test", "correct horse battery"]]);
  await unmount(tree);
});

test("the password reveal carries its name as text, not only as a label", async () => {
  // A control with `aria-pressed` loses its `aria-label` in the Android
  // WebView's accessibility tree, so the name has to exist as text too.
  const hiddenName = (control: ReturnType<typeof hostButton>): string =>
    control
      .findAll(
        (node) => node.type === "span" && String(node.props.className ?? "").includes("m1-sr-only")
      )
      .map((node) => textOf(node))
      .join(" ")
      .trim();

  const tree = await render({ ...baseProps, nativeSignIn: native() });
  await goToPassword(tree);

  const reveal = hostButton(tree, "Show password");
  expect(reveal.props["aria-pressed"]).toBe(false);
  expect(hiddenName(reveal)).toBe("Show password");

  await act(async () => {
    (reveal.props.onClick as () => void)();
  });

  const hide = hostButton(tree, "Hide password");
  expect(hide.props["aria-pressed"]).toBe(true);
  expect(hiddenName(hide)).toBe("Hide password");

  await unmount(tree);
});

test("create mode adds the name field and submits a sign-up", async () => {
  const calls: [string, string, string][] = [];
  const tree = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "person@example.test",
    nativeSignIn: native({
      onSignUpWithPassword: async (email, password, name) => {
        calls.push([email, password, name]);
      }
    })
  });

  expect(field(tree, "m1-auth-email")).toBeUndefined();
  expect(field(tree, "m1-auth-name")).toBeDefined();
  expect(field(tree, "m1-auth-password")?.props.minLength).toBe(12);

  await fill(tree, "m1-auth-name", " Person ");
  await fill(tree, "m1-auth-password", "correct horse battery");
  await submit(tree);

  expect(calls).toEqual([["person@example.test", "correct horse battery", "Person"]]);
  await unmount(tree);
});

test("a short create-account password never reaches the shell", async () => {
  let calls = 0;
  const tree = await render({
    ...baseProps,
    initialStep: "create",
    initialEmail: "person@example.test",
    nativeSignIn: native({
      onSignUpWithPassword: async () => {
        calls += 1;
      }
    })
  });

  await fill(tree, "m1-auth-name", "Person");
  await fill(tree, "m1-auth-password", "short");
  await submit(tree);

  expect(calls).toBe(0);
  expect(tree.root.findAllByProps({ id: "m1-auth-error" }).length).toBe(1);
  expect(JSON.stringify(tree.toJSON())).toContain("Use a password of at least 12 characters.");
  await unmount(tree);
});

test("every signed-in failure code shows its fixed copy and no backend text", async () => {
  const codes: NativePasswordFailureCode[] = [
    "invalid-credentials",
    "email-unverified",
    "email-in-use",
    "password-too-short",
    "rate-limited",
    "storage",
    "storage-unavailable",
    "unavailable",
    "unknown"
  ];

  for (const code of codes) {
    const failure = new NativePasswordFailure(code);
    const tree = await render({
      ...baseProps,
      nativeSignIn: native({
        onSignInWithPassword: async () => {
          throw failure;
        }
      })
    });

    await signIn(tree);

    const row = tree.root.findByProps({ id: "m1-auth-error" });
    const rendered = JSON.stringify(tree.toJSON());
    expect(row).toBeDefined();
    expect(rendered).toContain(failure.message);
    expect(rendered).not.toContain("backend");
    await unmount(tree);
  }
});

test("a non-port failure falls back to the fixed generic copy", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        throw new Error("transport detail");
      }
    })
  });

  await signIn(tree);

  expect(tree.root.findByProps({ id: "m1-auth-error" })).toBeDefined();
  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("Sign-in failed. Try again.");
  expect(rendered).not.toContain("transport detail");
  await unmount(tree);
});

test("Use a device code starts the fallback grant", async () => {
  let begun = 0;
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onBegin: async () => {
        begun += 1;
      }
    })
  });

  await openTrouble(tree);
  await act(async () => {
    hostButton(tree, "Use a device code").props.onClick();
    await Promise.resolve();
  });
  expect(begun).toBe(1);
  await unmount(tree);
});

test("the device grant keeps its code, spinner copy, and cancel", async () => {
  let cancelled = 0;
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      state: "waiting",
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      onCancel: async () => {
        cancelled += 1;
      }
    })
  });

  const code = tree.root.findByProps({ "data-testid": "m1-native-user-code" });
  expect(code.props.children).toBe("ABCD-EFGH");
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-form" }).length).toBe(0);
  expect(
    tree.root
      .findAllByType("button")
      .some((button) => button.props["aria-label"] === "Copy device code")
  ).toBe(true);

  const cancel = hostButton(tree, "Cancel device sign-in");
  await act(async () => {
    cancel.props.onClick();
    await Promise.resolve();
  });
  expect(cancelled).toBe(1);

  await unmount(tree);
});

test("a sign-up awaiting verification offers a resend", async () => {
  const tree = await render({
    ...baseProps,
    status: "verify-email",
    pendingEmail: "person@example.test",
    nativeSignIn: native()
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-state-verify-email" }).length).toBe(1);
  expect(JSON.stringify(tree.toJSON())).toContain("Check your inbox");
  expect(hostButton(tree, "Resend verification email")).toBeDefined();
  expect(hostButton(tree, "Back to sign in")).toBeDefined();

  await unmount(tree);
});

test("a resend shows the neutral confirmation", async () => {
  let resends = 0;
  const tree = await render({
    ...baseProps,
    status: "verify-email",
    pendingEmail: "person@example.test",
    onResend: async () => {
      resends += 1;
    },
    nativeSignIn: native()
  });

  await act(async () => {
    hostButton(tree, "Resend verification email").props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(resends).toBe(1);
  // The confirmation is uniform, so it never confirms that an address exists.
  expect(JSON.stringify(tree.toJSON())).toContain(
    "If that address still needs verification, we sent a new email."
  );
  expect(JSON.stringify(tree.toJSON())).not.toContain("Email sent.");

  await unmount(tree);
});

test("a failed resend uses inbox copy, never sign-in copy", async () => {
  const tree = await render({
    ...baseProps,
    status: "verify-email",
    pendingEmail: "person@example.test",
    onResend: async () => {
      throw new AuthFailure("SEND_VERIFICATION_FAILED");
    },
    nativeSignIn: native()
  });

  await act(async () => {
    hostButton(tree, "Resend verification email").props.onClick();
    await Promise.resolve();
  });
  await settle();

  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("We couldn't send that email. Try again.");
  expect(rendered).not.toContain("Sign-in failed. Try again.");

  await unmount(tree);
});

test("a throttled resend keeps the wait copy on the verification card", async () => {
  const tree = await render({
    ...baseProps,
    status: "verify-email",
    pendingEmail: "person@example.test",
    onResend: async () => {
      throw new AuthFailure("RATE_LIMITED");
    },
    nativeSignIn: native()
  });

  await act(async () => {
    hostButton(tree, "Resend verification email").props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(JSON.stringify(tree.toJSON())).toContain(
    "Too many attempts. Wait a moment and try again."
  );

  await unmount(tree);
});

test("a device failure keeps the password form and shows fixed copy", async () => {
  const message = "Device sign-in was denied in the browser.";
  const tree = await render({
    ...baseProps,
    message,
    nativeSignIn: native({ state: "error" })
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-form" }).length).toBe(1);
  const alert = tree.root.findByProps({ role: "alert" });
  expect(alert).toBeDefined();
  expect(JSON.stringify(tree.toJSON())).toContain(message);

  await unmount(tree);
});

test("the gate has no account tabs, and back returns to the address", async () => {
  const tree = await render({ ...baseProps, nativeSignIn: native() });

  expect(tree.root.findAllByProps({ "aria-current": "true" })).toHaveLength(0);
  expect(
    tree.root
      .findAllByType("button")
      .some((button) => String(button.props["aria-label"]).startsWith("Switch to"))
  ).toBe(false);

  await goToPassword(tree, "person@example.test");
  expect(field(tree, "m1-auth-email")).toBeUndefined();

  await act(async () => {
    hostButton(tree, "Back to email").props.onClick();
  });
  expect(field(tree, "m1-auth-email")?.props.value).toBe("person@example.test");

  await unmount(tree);
});

test("a rejected submit clears the password but keeps the email", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        throw new NativePasswordFailure("invalid-credentials");
      }
    })
  });

  await signIn(tree, "person@example.test", "wrong password");

  expect(field(tree, "m1-auth-password")?.props.value).toBe("");
  expect(JSON.stringify(tree.toJSON())).toContain("person@example.test");
  expect(JSON.stringify(tree.toJSON())).toContain("Email or password is incorrect.");

  await unmount(tree);
});

test("oversize fields are refused before the shell is called", async () => {
  let calls = 0;
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        calls += 1;
      }
    })
  });

  await fill(tree, "m1-auth-email", `${"e".repeat(321)}@example.test`);
  await submit(tree);
  expect(calls).toBe(0);
  expect(JSON.stringify(tree.toJSON())).toContain("at most 320 characters");

  await goToPassword(tree, "person@example.test");
  await fill(tree, "m1-auth-password", "p".repeat(1025));
  await submit(tree);
  expect(calls).toBe(0);
  expect(JSON.stringify(tree.toJSON())).toContain("at most 1024 characters");

  await unmount(tree);
});

test("a secure-storage failure disables the device fallback and explains why", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        throw new NativePasswordFailure("storage-unavailable");
      }
    })
  });

  await signIn(tree);

  await act(async () => {
    hostButton(tree, "Back to email").props.onClick();
  });

  // The reason is visible before the disclosure is opened, and the disabled
  // Google button points at it.
  expect(JSON.stringify(tree.toJSON())).toContain("Sign-in needs secure storage on this device.");
  const google = buttonByText(tree, "Continue with Google");
  expect(google.props.disabled).toBe(true);
  expect(google.props["aria-describedby"]).toBe("m1-native-device-unavailable");
  expect(
    tree.root
      .findAllByType("button")
      .some((node) => node.props["aria-label"] === "Use a device code")
  ).toBe(false);

  await openTrouble(tree);
  const device = hostButton(tree, "Use a device code");
  expect(device.props.disabled).toBe(true);
  expect(device.props["aria-describedby"]).toBe("m1-native-device-unavailable");

  await unmount(tree);
});

test("leaving the first screen clears a stale device error", async () => {
  const message = "Device sign-in was denied in the browser.";
  const tree = await render({
    ...baseProps,
    message,
    nativeSignIn: native({ state: "error" })
  });
  expect(JSON.stringify(tree.toJSON())).toContain(message);

  await goToPassword(tree);
  expect(JSON.stringify(tree.toJSON())).not.toContain(message);

  await unmount(tree);
});

test("the typed email survives the device fallback and back", async () => {
  const tree = await render({ ...baseProps, nativeSignIn: native() });
  await fill(tree, "m1-auth-email", "person@example.test");

  await update(tree, {
    ...baseProps,
    nativeSignIn: native({ state: "beginning" })
  });
  expect(field(tree, "m1-auth-email")).toBeUndefined();

  await update(tree, { ...baseProps, nativeSignIn: native() });
  expect(field(tree, "m1-auth-email")?.props.value).toBe("person@example.test");

  await unmount(tree);
});

test("opening the reset card clears the abandoned password", async () => {
  const tree = await render({ ...baseProps, nativeSignIn: native() });

  await goToPassword(tree, "person@example.test");
  await fill(tree, "m1-auth-password", "correct horse battery");
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });
  await act(async () => {
    hostButton(tree, "Back to sign in").props.onClick();
  });

  expect(field(tree, "m1-auth-password")?.props.value).toBe("");
  expect(JSON.stringify(tree.toJSON())).toContain("person@example.test");

  await unmount(tree);
});

test("closing the reset card returns focus to the password field", async () => {
  const focused: string[] = [];
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<M1AuthGate {...baseProps} nativeSignIn={native()} />, {
      createNodeMock: (element) => {
        const props = element.props as Record<string, unknown>;
        return {
          focus: () => {
            if (typeof props.id === "string") focused.push(props.id);
          }
        };
      }
    });
  });

  await goToPassword(tree);
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });
  await act(async () => {
    hostButton(tree, "Back to sign in").props.onClick();
  });

  expect(focused).toContain("m1-auth-password");
  await unmount(tree);
});

test("forgot password sends the typed address and says the link opens in a browser", async () => {
  const requested: string[] = [];
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onRequestPasswordReset: async (email) => {
        requested.push(email);
      }
    })
  });

  await goToPassword(tree, "person@example.test");
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });

  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-reset-form" }).length).toBe(1);
  expect(field(tree, "m1-auth-reset-email")?.props.value).toBe("person@example.test");
  await submitReset(tree);

  expect(requested).toEqual(["person@example.test"]);
  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("If an account exists for that address");
  expect(rendered).toContain("Open it in a browser");

  await unmount(tree);
});

test("forgot password shows the rate-limit copy on 429", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onRequestPasswordReset: async () => {
        throw new PasswordResetFailure("RATE_LIMITED");
      }
    })
  });

  await goToPassword(tree, "person@example.test");
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });
  await submitReset(tree);

  expect(JSON.stringify(tree.toJSON())).toContain(
    "Too many attempts. Wait a moment and try again."
  );

  await unmount(tree);
});

test("forgot password shows why it is unavailable when the service is unreachable", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onRequestPasswordReset: async () => {
        throw new PasswordResetFailure("network");
      }
    })
  });

  await goToPassword(tree, "person@example.test");
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });
  await submitReset(tree);

  expect(JSON.stringify(tree.toJSON())).toContain(
    "Could not reach the sign-in service. Try again."
  );

  await unmount(tree);
});

test("Continue with Google shows progress, then the port's fixed failure copy", async () => {
  let started = 0;
  let reject!: (error: unknown) => void;
  const attempt = new Promise<void>((_, fail) => {
    reject = fail;
  });
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: () => {
        started += 1;
        return attempt;
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });

  expect(started).toBe(1);
  // The wait is a status card, not a button with swapped copy.
  expect(JSON.stringify(tree.toJSON())).toContain("Finish in your browser");
  expect(hostButton(tree, "Cancel Google sign-in").props.className).toContain("h-11");
  // The email form cannot submit while the browser leg owns the gate.
  expect(hostButton(tree, "Continue").props.disabled).toBe(true);

  await act(async () => {
    reject(new NativeOAuthFailure("denied"));
    await Promise.resolve();
  });

  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("Google sign-in was cancelled.");
  expect(rendered).not.toContain("Finish in your browser");
  expect(buttonByText(tree, "Continue with Google").props.disabled).toBe(false);
  expect(hostButton(tree, "Continue").props.disabled).toBe(false);

  await unmount(tree);
});

test("the Google handoff announces progress and can be cancelled", async () => {
  let cancelled = 0;
  let finish!: () => void;
  const attempt = new Promise<void>((done) => {
    finish = done;
  });
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: () => attempt,
      onCancelGoogle: async () => {
        cancelled += 1;
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });

  const statusText = JSON.stringify(
    tree.root.findAllByProps({ role: "status" }).map((node) => node.props.children)
  );
  expect(statusText).toContain("Waiting for Google sign-in to finish in your browser.");
  expect(JSON.stringify(tree.toJSON())).toContain(
    "Your browser is open. Come back here when you approve."
  );

  await act(async () => {
    hostButton(tree, "Cancel Google sign-in").props.onClick();
    await Promise.resolve();
  });
  expect(cancelled).toBe(1);

  // The gate returns to idle once the attempt it awaited settles.
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  expect(buttonByText(tree, "Continue with Google").props.disabled).toBe(false);

  await unmount(tree);
});

test("the Google wait moves focus to Cancel and back to the button", async () => {
  const focused: string[] = [];
  let finish!: () => void;
  const attempt = new Promise<void>((done) => {
    finish = done;
  });
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <M1AuthGate {...baseProps} nativeSignIn={native({ onSignInWithGoogle: () => attempt })} />,
      {
        createNodeMock: (element) => {
          const props = element.props as Record<string, unknown>;
          return {
            focus: () => {
              const label =
                typeof props["aria-label"] === "string"
                  ? (props["aria-label"] as string)
                  : textOf(props.children);
              if (label !== "") focused.push(label);
            }
          };
        }
      }
    );
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });
  // The Google button is disabled while the browser leg runs, so focus moves
  // to the Cancel control that replaces it.
  expect(focused).toContain("Cancel Google sign-in");

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  expect(focused.at(-1)).toBe("Continue with Google");

  await unmount(tree);
});

test("a password submit clears a stale Google failure", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        throw new NativeOAuthFailure("unavailable");
      },
      onSignInWithPassword: async () => {
        throw new NativePasswordFailure("unknown");
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });
  const googleCopy = "Could not reach the sign-in service. Try again.";
  expect(JSON.stringify(tree.toJSON())).toContain(googleCopy);

  await goToPassword(tree);
  // Only the action in flight owns the alert row.
  expect(JSON.stringify(tree.toJSON())).not.toContain(googleCopy);

  await fill(tree, "m1-auth-password", "correct horse battery");
  await submit(tree);
  expect(tree.root.findAllByProps({ role: "alert" }).length).toBe(1);

  await unmount(tree);
});

test("opening the reset card clears a stale Google failure", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        throw new NativeOAuthFailure("unavailable");
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });
  const googleCopy = "Could not reach the sign-in service. Try again.";
  expect(JSON.stringify(tree.toJSON())).toContain(googleCopy);

  await goToPassword(tree);
  await act(async () => {
    hostButton(tree, "Forgot password?").props.onClick();
  });

  expect(JSON.stringify(tree.toJSON())).not.toContain(googleCopy);

  await unmount(tree);
});

test("a Google failure never uses the form error row or backend text", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        throw new Error("transport detail");
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });

  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("Sign-in failed. Try again.");
  expect(rendered).not.toContain("transport detail");
  expect(tree.root.findAllByProps({ id: "m1-auth-error" }).length).toBe(0);
  expect(tree.root.findAllByProps({ role: "alert" }).length).toBe(1);

  await unmount(tree);
});

test("leaving the first screen clears a stale Google failure", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        throw new NativeOAuthFailure("unavailable");
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });
  expect(JSON.stringify(tree.toJSON())).toContain(
    "Could not reach the sign-in service. Try again."
  );

  await goToPassword(tree);
  expect(JSON.stringify(tree.toJSON())).not.toContain(
    "Could not reach the sign-in service. Try again."
  );

  await unmount(tree);
});

test("an abandoned browser leg shows its fixed line in the Google alert", async () => {
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        throw new NativeOAuthFailure("abandoned");
      }
    })
  });

  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });

  const rendered = JSON.stringify(tree.toJSON());
  expect(rendered).toContain("The browser closed before sign-in completed. Nothing was saved.");
  expect(tree.root.findAllByProps({ id: "m1-auth-error" }).length).toBe(0);
  expect(tree.root.findAllByProps({ role: "alert" }).length).toBe(1);
  expect(buttonByText(tree, "Continue with Google").props.disabled).toBe(false);

  await unmount(tree);
});

test("the web gate opens email-first and keeps Google as the second door", async () => {
  const tree = await render(baseProps);
  expect(tree.root.findAllByProps({ "data-testid": "m1-auth-form" }).length).toBe(1);
  expect(field(tree, "m1-auth-password")).toBeUndefined();
  expect(JSON.stringify(tree.toJSON())).toContain("Continue with Google");

  await goToPassword(tree);
  expect(field(tree, "m1-auth-password")?.props.type).toBe("password");

  await unmount(tree);
});

test("native create is offered only after generic invalid credentials", async () => {
  const before = await render({ ...baseProps, nativeSignIn: native() });
  await goToPassword(before);
  expect(
    before.root
      .findAllByType("button")
      .some((node) => node.props["aria-label"] === "Create an account instead")
  ).toBe(false);

  const network = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        throw new NativePasswordFailure("unavailable");
      }
    })
  });
  await signIn(network);
  expect(
    network.root
      .findAllByType("button")
      .some((node) => node.props["aria-label"] === "Create an account instead")
  ).toBe(false);

  const invalid = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        throw new NativePasswordFailure("invalid-credentials");
      }
    })
  });
  await signIn(invalid, "person@example.test");
  expect(hostButton(invalid, "Create an account instead")).toBeDefined();
  expect(JSON.stringify(invalid.toJSON())).toContain("person@example.test");

  await act(async () => {
    hostButton(invalid, "Create an account instead").props.onClick();
  });
  expect(field(invalid, "m1-auth-name")).toBeDefined();
  expect(JSON.stringify(invalid.toJSON())).toContain("person@example.test");

  await unmount(before);
  await unmount(network);
  await unmount(invalid);
});

test("native create focuses the name field when it opens", async () => {
  const focused: string[] = [];
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <M1AuthGate
        {...baseProps}
        nativeSignIn={native({
          onSignInWithPassword: async () => {
            throw new NativePasswordFailure("invalid-credentials");
          }
        })}
      />,
      {
        createNodeMock: (element) => {
          const props = element.props as Record<string, unknown>;
          return {
            focus: () => {
              if (typeof props.id === "string") focused.push(props.id);
            }
          };
        }
      }
    );
  });

  await signIn(tree);
  await act(async () => {
    hostButton(tree, "Create an account instead").props.onClick();
  });
  expect(focused.at(-1)).toBe("m1-auth-name");

  await unmount(tree);
});

test("native gate offers the optional referral field and keeps a submitted code in memory", async () => {
  let calls = 0;
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithPassword: async () => {
        calls += 1;
      }
    })
  });

  expect(hostButton(tree, "Have a referral code?")).toBeDefined();
  expect(field(tree, "m1-auth-referral-code")).toBeUndefined();
  await act(async () => {
    hostButton(tree, "Have a referral code?").props.onClick();
  });
  const referral = field(tree, "m1-auth-referral-code");
  expect(referral).toBeDefined();
  expect(referral?.props.required).toBeUndefined();
  expect(referral?.props.autoComplete).toBe("off");
  expect(referral?.props.spellCheck).toBe(false);
  expect(JSON.stringify(tree.toJSON())).toContain("You can add it after signing in too.");

  await fill(tree, "m1-auth-referral-code", " NATIVE_1 ");
  await signIn(tree);

  expect(calls).toBe(1);
  expect(pendingReferralCode.peek()).toBe("NATIVE_1");
  await unmount(tree);
});

test("native gate prefills a captured referral code", async () => {
  const tree = await render({
    ...baseProps,
    capturedReferralCode: "NATIVE_PRE",
    nativeSignIn: native()
  });
  expect(hostButton(tree, "Have a referral code?").props["aria-expanded"]).toBe(true);
  expect(field(tree, "m1-auth-referral-code")?.props.value).toBe("NATIVE_PRE");
  await unmount(tree);
});

test("native Google keeps a pasted referral code in memory before the handoff", async () => {
  let starts = 0;
  const seen: Array<string | null> = [];
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onSignInWithGoogle: async () => {
        starts += 1;
        seen.push(pendingReferralCode.peek());
      }
    })
  });
  await act(async () => {
    hostButton(tree, "Have a referral code?").props.onClick();
  });
  await fill(tree, "m1-auth-referral-code", "NATIVE_GOOGLE");
  await act(async () => {
    buttonByText(tree, "Continue with Google").props.onClick();
    await Promise.resolve();
  });

  expect(starts).toBe(1);
  expect(seen).toEqual(["NATIVE_GOOGLE"]);
  expect(pendingReferralCode.peek()).toBe("NATIVE_GOOGLE");
  await unmount(tree);
});

test("native referral entry shows on desktop and stays hidden on phone", async () => {
  const desktop = await render({
    ...baseProps,
    storePlatform: null,
    nativeSignIn: native()
  });
  expect(hostButton(desktop, "Have a referral code?")).toBeDefined();
  await unmount(desktop);

  for (const storePlatform of ["android", "ios"] as const) {
    const phone = await render({
      ...baseProps,
      storePlatform,
      nativeSignIn: native()
    });
    expect(
      phone.root
        .findAllByType("button")
        .some((button) => button.props["aria-label"] === "Have a referral code?")
    ).toBe(false);
    expect(field(phone, "m1-auth-referral-code")).toBeUndefined();
    await unmount(phone);
  }
});

test("native device-code handoff keeps a typed referral code in memory", async () => {
  const seen: Array<string | null> = [];
  const tree = await render({
    ...baseProps,
    nativeSignIn: native({
      onBegin: async () => {
        seen.push(pendingReferralCode.peek());
      }
    })
  });
  await act(async () => {
    hostButton(tree, "Have a referral code?").props.onClick();
  });
  await fill(tree, "m1-auth-referral-code", " DEVICE_1 ");
  await openTrouble(tree);
  await act(async () => {
    hostButton(tree, "Use a device code").props.onClick();
    await Promise.resolve();
  });

  expect(seen).toEqual(["DEVICE_1"]);
  expect(pendingReferralCode.peek()).toBe("DEVICE_1");
  await unmount(tree);
});
