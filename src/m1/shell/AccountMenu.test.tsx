import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { M1AccountMenu, type M1AccountMenuProps } from "./AccountMenu";

type RenderResult = {
  root: ReactTestRenderer;
  focused: string[];
  triggerRef: { current: HTMLButtonElement | null };
  calls: string[];
};

function renderMenu(overrides: Partial<M1AccountMenuProps> = {}): RenderResult {
  const focused: string[] = [];
  const calls: string[] = [];
  const triggerRef: { current: HTMLButtonElement | null } = { current: null };

  const props: M1AccountMenuProps = {
    email: "person@example.test",
    statusTone: "ok",
    statusLabel: "Up to date",
    triggerRef,
    onOpenSettings: (tab) => calls.push(tab ?? "default"),
    onOpenSecurity: () => calls.push("security"),
    onOpenHelp: () => calls.push("help"),
    onSignOut: () => calls.push("signout"),
    ...overrides
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(<M1AccountMenu {...props} />, {
      createNodeMock: (element: ReactElement) => {
        const props = element.props as Record<string, unknown>;
        const id =
          (typeof props["data-testid"] === "string" ? props["data-testid"] : undefined) ??
          (typeof props["aria-label"] === "string" ? props["aria-label"] : "node");
        return {
          focus: () => focused.push(id),
          querySelectorAll: () => []
        };
      }
    });
  });

  return { root, focused, triggerRef, calls };
}

function byTestId(root: ReactTestRenderer, id: string) {
  return root.root.findByProps({ "data-testid": id });
}

function openMenu(result: RenderResult): void {
  act(() => {
    result.root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Account and settings")
      ?.props.onClick();
  });
}

test("the menu opens on the first destination and routes each destination", () => {
  const result = renderMenu();
  expect(result.root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  openMenu(result);
  expect(result.root.root.findAllByProps({ role: "menu" })).toHaveLength(1);
  // There is no identity row; the first destination takes focus.
  expect(
    result.root.root.findAllByProps({ "data-testid": "m1-account-menu-account" })
  ).toHaveLength(0);
  expect(result.focused.at(-1)).toBe("m1-account-menu-instructions");

  act(() => byTestId(result.root, "m1-account-menu-instructions").props.onClick());
  expect(result.calls).toEqual(["instructions"]);

  openMenu(result);
  act(() => byTestId(result.root, "m1-account-menu-settings").props.onClick());
  expect(result.calls).toEqual(["instructions", "default"]);

  openMenu(result);
  act(() => byTestId(result.root, "m1-account-menu-security").props.onClick());
  expect(result.calls).toEqual(["instructions", "default", "security"]);

  openMenu(result);
  act(() => byTestId(result.root, "m1-account-menu-help").props.onClick());
  expect(result.calls).toEqual(["instructions", "default", "security", "help"]);

  result.root.unmount();
});

test("sign out confirms with the Settings copy and backs out on Escape", () => {
  const result = renderMenu();
  openMenu(result);

  act(() => byTestId(result.root, "m1-account-menu-signout").props.onClick());
  const dialog = result.root.root.findByProps({ role: "alertdialog" });
  const confirmText = JSON.stringify(result.root.toJSON());
  expect(confirmText).toContain("Sign out of person@example.test?");
  expect(confirmText).toContain("Your encrypted history stays in your workspace.");
  expect(
    result.root.root.findByProps({ "data-testid": "m1-account-signout-cancel" })
  ).toBeDefined();
  expect(result.focused.at(-1)).toBe("m1-account-signout-cancel");

  act(() => {
    (dialog.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(result.root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(result.root.root.findAllByProps({ role: "menu" })).toHaveLength(1);
  expect(result.focused.at(-1)).toBe("m1-account-menu-signout");

  act(() => byTestId(result.root, "m1-account-menu-signout").props.onClick());
  act(() => byTestId(result.root, "m1-account-signout-confirm-button").props.onClick());
  expect(result.calls).toEqual(["signout"]);

  result.root.unmount();
});

test("a local transcript names its consequence and only the confirm signs out", () => {
  const result = renderMenu({ historyMode: "local" });
  openMenu(result);
  act(() => byTestId(result.root, "m1-account-menu-signout").props.onClick());
  const localText = JSON.stringify(result.root.toJSON());
  expect(localText).toContain("Sign out of person@example.test?");
  expect(localText).toContain("The transcript on this device will be removed.");

  // Cancel returns to the list without signing out.
  act(() => byTestId(result.root, "m1-account-signout-cancel").props.onClick());
  expect(result.calls).toEqual([]);
  expect(result.focused.at(-1)).toBe("m1-account-menu-signout");

  result.root.unmount();
});

test("Tab closes the menu and hands focus back to the trigger", async () => {
  const result = renderMenu();
  openMenu(result);
  const menu = result.root.root.findByProps({ role: "menu" });

  act(() => {
    (menu.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });

  expect(result.focused.at(-1)).toBe("Account and settings");
  const exiting = byTestId(result.root, "m1-account-menu");
  expect(exiting.props["data-state"]).toBe("closed");
  expect(exiting.props["aria-hidden"]).toBe(true);
  expect(exiting.props.inert).toBe("");
  expect(exiting.props.className).toContain("animate-out");
  expect(exiting.props.className).toContain("pointer-events-none");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(result.root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  result.root.unmount();
});

test("reopening the account menu mid-exit cancels the timer without replaying the entrance", async () => {
  const result = renderMenu();
  openMenu(result);
  const menu = byTestId(result.root, "m1-account-menu");
  expect(menu.props.className).toContain("animate-in");

  act(() => {
    (
      result.root.root.findByProps({ role: "menu" }).props.onKeyDown as (
        event: Record<string, unknown>
      ) => void
    )({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(byTestId(result.root, "m1-account-menu").props["data-state"]).toBe("closed");

  openMenu(result);
  const reopened = byTestId(result.root, "m1-account-menu");
  expect(reopened.props["data-state"]).toBe("open");
  expect(reopened.props.className).not.toContain("animate-in");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(result.root.root.findAllByProps({ role: "menu" })).toHaveLength(1);
  result.root.unmount();
});

test("account trigger and menu rows carry press feedback", () => {
  const result = renderMenu();
  const trigger = result.root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Account and settings");
  expect(trigger?.props.className).toContain("m1-press");
  openMenu(result);
  expect(byTestId(result.root, "m1-account-menu-instructions").props.className).toContain(
    "m1-press"
  );
  result.root.unmount();
});

test("a native account with no email still names the sign-out subject", () => {
  const result = renderMenu({ email: null, statusLabel: "Saved on this device" });
  openMenu(result);
  act(() => byTestId(result.root, "m1-account-menu-signout").props.onClick());
  expect(JSON.stringify(result.root.toJSON())).toContain("Sign out of this account?");
  result.root.unmount();
});

test("the plan row opens Plan and takes first focus when provided", () => {
  let opened = 0;
  const result = renderMenu({
    onOpenPlan: () => {
      opened += 1;
    },
    planLabel: "Pro"
  });
  openMenu(result);
  expect(result.focused.at(-1)).toBe("m1-account-menu-plan");
  const row = byTestId(result.root, "m1-account-menu-plan");
  expect(JSON.stringify(result.root.toJSON())).toContain("Plan & usage");
  expect(JSON.stringify(result.root.toJSON())).toContain("Pro");
  act(() => row.props.onClick());
  expect(opened).toBe(1);
  result.root.unmount();
});
