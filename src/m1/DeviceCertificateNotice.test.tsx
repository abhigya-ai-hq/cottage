import { expect, test } from "bun:test";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";
import { act, create } from "react-test-renderer";
import { DeviceCertificateNotice } from "./DeviceCertificateNotice";
import type {
  DeviceCertificateNoticeAction,
  DeviceCertificateNoticeCopy
} from "./deviceCertificateCopy";

const LIMIT: DeviceCertificateNoticeCopy = {
  title: "This account has reached its device limit",
  body: "Remove a device you no longer use, then retry.",
  action: "manage-devices",
  actionLabel: "Manage devices",
  secondaryAction: "retry",
  secondaryActionLabel: "Retry"
};

const SIGN_IN: DeviceCertificateNoticeCopy = {
  title: "Your sign-in is no longer valid",
  body: "Sign in again to get a device certificate.",
  action: "sign-in",
  actionLabel: "Sign in again"
};

function visible(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : visible(child)))
    .join(" ");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => visible(node) === label);
}

function render(
  copy: DeviceCertificateNoticeCopy,
  options: { readonly busy?: boolean } = {}
): { readonly root: ReactTestRenderer; readonly actions: DeviceCertificateNoticeAction[] } {
  const actions: DeviceCertificateNoticeAction[] = [];
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <DeviceCertificateNotice
        copy={copy}
        busy={options.busy === true}
        onAction={(action) => actions.push(action)}
      />
    );
  });
  return { root, actions };
}

test("it is a polite status, not an interrupting alert", () => {
  const { root } = render(LIMIT);
  const bar = root.root.findByProps({ "data-testid": "m1-cert-notice" });
  // The app is local-only, not broken: history is readable and nothing was
  // lost, so the bar must not interrupt the reader mid-sentence.
  expect(bar.props.role).toBe("status");
  expect(bar.props["aria-live"]).toBe("polite");
  root.unmount();
});

test("it keeps the refusal on one line and the explanation as its description", () => {
  const { root } = render(SIGN_IN);
  const line = root.root.findByProps({ title: SIGN_IN.body });
  const detailId = line.props["aria-describedby"];
  expect(detailId).toBeTruthy();
  expect(line.props.title).toBe(SIGN_IN.body);
  const detail = root.root.findByProps({ id: detailId });
  expect(visible(detail)).toContain(SIGN_IN.body);
  root.unmount();
});

test("a notice can be dismissed without reporting an action", () => {
  let dismissed = 0;
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <DeviceCertificateNotice copy={SIGN_IN} onAction={() => {}} onDismiss={() => dismissed++} />
    );
  });
  const close = root.root.findByProps({ "data-testid": "m1-cert-notice-dismiss" });
  expect(close.props["aria-label"]).toBe("Dismiss sync notice");
  act(() => {
    close.props.onClick();
  });
  expect(dismissed).toBe(1);
  root.unmount();
});

test("the device cap renders both ways out and reports the exact action", () => {
  const { root, actions } = render(LIMIT);
  const manage = button(root, "Manage devices");
  const retry = button(root, "Retry");
  expect(manage).toBeDefined();
  expect(retry).toBeDefined();
  expect(manage?.props.disabled).toBe(false);

  act(() => {
    manage?.props.onClick();
  });
  act(() => {
    retry?.props.onClick();
  });
  expect(actions).toEqual(["manage-devices", "retry"]);
  root.unmount();
});

test("a busy notice disables every action so one click is one request", () => {
  const { root, actions } = render(LIMIT, { busy: true });
  const buttons = root.root.findAllByType("button");
  expect(buttons).toHaveLength(2);
  for (const node of buttons) expect(node.props.disabled).toBe(true);
  // A disabled button does not fire; nothing reaches the handler here.
  expect(actions).toEqual([]);
  root.unmount();
});

test("a single-action refusal renders one button", () => {
  const { root, actions } = render(SIGN_IN);
  expect(root.root.findAllByType("button")).toHaveLength(1);
  const signIn = button(root, "Sign in again");
  act(() => {
    signIn?.props.onClick();
  });
  expect(actions).toEqual(["sign-in"]);
  root.unmount();
});
