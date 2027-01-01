import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { WorkspaceGate, type WorkspaceGateView } from "./WorkspaceGate";

function render(element: ReactElement): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(element);
  });
  return root;
}

function collect(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(collect).join("");
  if (typeof node === "object" && node !== null && "children" in node) {
    return collect((node as { readonly children?: unknown }).children);
  }
  return "";
}

function text(root: ReactTestRenderer): string {
  return collect(root.toJSON());
}

function buttons(root: ReactTestRenderer): string[] {
  return root.root
    .findAllByType("button")
    .map((node) => collect(node.props.children as unknown) as string);
}

function click(root: ReactTestRenderer, label: string): void {
  const node = root.root
    .findAllByType("button")
    .find((candidate) => collect(candidate.props.children as unknown).includes(label));
  if (node === undefined) throw new Error(`no button with label ${label}`);
  act(() => {
    node.props.onClick();
  });
}

function gate(
  view: WorkspaceGateView,
  handlers: Partial<
    Record<"onRetryCheck" | "onTryAgain" | "onDelete" | "onSignOut", () => void>
  > = {}
) {
  return render(
    <WorkspaceGate
      view={view}
      onRetryCheck={handlers.onRetryCheck ?? (() => {})}
      onTryAgain={handlers.onTryAgain ?? (() => {})}
      onDelete={handlers.onDelete ?? (() => {})}
      onSignOut={handlers.onSignOut}
    />
  );
}

test("checking state shows the quiet status and no action", () => {
  const root = gate({ status: "checking" });
  expect(text(root)).toContain("Checking your account");
  expect(root.root.findByProps({ "data-testid": "m1-gate-announcement" }).props.role).toBe(
    "status"
  );
  expect(text(root)).not.toContain("This only takes a moment.");
  expect(buttons(root)).toEqual([]);
});

test("an expired check error offers sign in again, not a re-check loop", () => {
  let retries = 0;
  let signOuts = 0;
  const root = gate(
    { status: "check-error", expired: true },
    {
      onRetryCheck: () => {
        retries += 1;
      },
      onSignOut: () => {
        signOuts += 1;
      }
    }
  );
  expect(text(root)).toContain("Your session expired.");
  expect(text(root)).toContain("Sign in again to continue.");
  expect(buttons(root)).toEqual(["Sign in again"]);
  click(root, "Sign in again");
  expect(signOuts).toBe(1);
  expect(retries).toBe(0);
});

test("an expired check error without a sign-out handler falls back to re-check", () => {
  let retries = 0;
  const root = gate(
    { status: "check-error", expired: true },
    {
      onRetryCheck: () => {
        retries += 1;
      }
    }
  );
  expect(buttons(root)).toEqual(["Sign in again"]);
  click(root, "Sign in again");
  expect(retries).toBe(1);
});

test("check error shows retry and only requests a re-check", () => {
  let retries = 0;
  let tries = 0;
  let deletes = 0;
  const root = gate(
    { status: "check-error" },
    {
      onRetryCheck: () => {
        retries += 1;
      },
      onTryAgain: () => {
        tries += 1;
      },
      onDelete: () => {
        deletes += 1;
      }
    }
  );
  expect(text(root)).toContain("Couldn't open your account.");
  expect(text(root)).toContain("Check your connection and try again.");
  expect(buttons(root)).toEqual(["Retry"]);
  click(root, "Retry");
  expect(retries).toBe(1);
  expect(tries).toBe(0);
  expect(deletes).toBe(0);
});

test("setup incomplete with no local pending offers check again + delete", () => {
  const root = gate({ status: "setup-incomplete", hasLocalPending: false });
  expect(text(root)).toContain("Setup for this account didn't finish.");
  expect(buttons(root)).toEqual(["Check again", "Delete and start again"]);
});

test("setup incomplete with a local pending record offers try again + delete", () => {
  let tries = 0;
  let deletes = 0;
  const root = gate(
    { status: "setup-incomplete", hasLocalPending: true },
    {
      onTryAgain: () => {
        tries += 1;
      },
      onDelete: () => {
        deletes += 1;
      }
    }
  );
  expect(text(root)).toContain("Your setup didn't finish.");
  expect(buttons(root)).toEqual(["Try again", "Delete and start again"]);
  click(root, "Try again");
  expect(tries).toBe(1);
  click(root, "Delete and start again");
  expect(deletes).toBe(1);
});

test("resetting non-retryable is poll-only", () => {
  const root = gate({ status: "resetting", retryable: false });
  expect(text(root)).toContain("Account reset is still in progress. Check again soon.");
  expect(buttons(root)).toEqual(["Check again"]);
});

test("resetting retryable calls reset to finish", () => {
  let tries = 0;
  const root = gate(
    { status: "resetting", retryable: true },
    {
      onTryAgain: () => {
        tries += 1;
      }
    }
  );
  expect(text(root)).toContain("Your account is resetting. This can take a moment.");
  expect(buttons(root)).toEqual(["Try again"]);
  click(root, "Try again");
  expect(tries).toBe(1);
});

test("reset-create-failed shows the reset-succeeded create copy and retries claim", () => {
  let tries = 0;
  const root = gate(
    { status: "reset-create-failed" },
    {
      onTryAgain: () => {
        tries += 1;
      }
    }
  );
  expect(text(root)).toContain(
    "Your old account was reset, but the new one couldn't be created. Try again."
  );
  expect(buttons(root)).toEqual(["Try again"]);
  click(root, "Try again");
  expect(tries).toBe(1);
});

test("gate errors render inline as an alert without replacing actions", () => {
  const root = render(
    <WorkspaceGate
      view={{ status: "resetting", retryable: true }}
      error="Reset didn't finish. Try again."
      onRetryCheck={() => {}}
      onTryAgain={() => {}}
      onDelete={() => {}}
    />
  );
  const alerts = root.root.findAllByProps({ role: "alert" });
  expect(alerts.length).toBe(1);
  expect(text(root)).toContain("Reset didn't finish. Try again.");
  expect(buttons(root)).toEqual(["Try again"]);
});
