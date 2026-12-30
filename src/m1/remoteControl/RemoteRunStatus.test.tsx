import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { EMPTY_REMOTE_CONTROLLER_STATE, type RemoteControllerState } from "./controllerModel";
import {
  REMOTE_RUN_FAILED_TEXT,
  REMOTE_RUN_LOADING_TEXT,
  REMOTE_RUN_OFFLINE_FALLBACK,
  REMOTE_RUN_TRUNCATED_TEXT,
  RemoteRunNotice,
  RemoteRunSkeleton,
  RemoteRunStatusLine,
  remoteRunHeaderState,
  remoteRunNeedsStop,
  remoteRunPhase,
  remoteRunStatusText
} from "./RemoteRunStatus";

function controller(overrides: Partial<RemoteControllerState> = {}): RemoteControllerState {
  return {
    ...EMPTY_REMOTE_CONTROLLER_STATE,
    hostDeviceId: "desktop-device",
    conversationId: "conversation-agent",
    online: true,
    snapshotLoaded: true,
    status: "running",
    ...overrides
  };
}

function plainText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : plainText(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function renderNotice(
  state: RemoteControllerState,
  onRetry?: () => Promise<void> | void
): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<RemoteRunNotice controller={state} onRetry={onRetry} />);
  });
  return tree;
}

test("one phase covers the host run and its status phrase names the host", () => {
  expect(remoteRunPhase(controller({ online: false }))).toBe("offline");
  expect(remoteRunPhase(controller({ loading: true }))).toBe("loading");
  for (const status of ["idle", "running", "needs_approval", "failed", "stopped"] as const) {
    expect(remoteRunPhase(controller({ status }))).toBe(
      status === "running" ? "running" : status === "needs_approval" ? "needs_approval" : status
    );
  }
  expect(remoteRunStatusText("loading", "Studio Mac")).toBe("Connecting to Studio Mac");
  expect(remoteRunStatusText("idle", "Studio Mac")).toBe("Idle on Studio Mac");
  expect(remoteRunStatusText("running", "Studio Mac")).toBe("Running on Studio Mac");
  expect(remoteRunStatusText("needs_approval", "Studio Mac")).toBe(
    "Waiting for approval on Studio Mac"
  );
  expect(remoteRunStatusText("failed", "Studio Mac")).toBe("Failed on Studio Mac");
  expect(remoteRunStatusText("stopped", "Studio Mac")).toBe("Stopped on Studio Mac");
  expect(remoteRunStatusText("offline", "Studio Mac")).toBe("Offline on Studio Mac");
});

test("only a live running or waiting host offers the composer Stop", () => {
  expect(remoteRunNeedsStop(controller({ status: "running" }))).toBe(true);
  expect(remoteRunNeedsStop(controller({ status: "needs_approval" }))).toBe(true);
  for (const status of ["idle", "failed", "stopped", null] as const) {
    expect(remoteRunNeedsStop(controller({ status }))).toBe(false);
  }
});

test("the header state carries host, phase, status text and project", () => {
  const header = remoteRunHeaderState(
    controller({ status: "needs_approval" }),
    "Studio Mac",
    "Pilot renewal"
  );
  expect(header).toEqual({
    hostLabel: "Studio Mac",
    phase: "needs_approval",
    text: "Waiting for approval on Studio Mac",
    projectLabel: "Pilot renewal"
  });
  expect(remoteRunHeaderState(controller(), "Studio Mac", "  ")?.projectLabel).toBeNull();

  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<RemoteRunStatusLine state={header} />);
  });
  const line = tree.root.findByProps({ "data-testid": "m1-chat-remote-status" });
  expect(line.props.role).toBe("status");
  expect(line.props["data-status"]).toBe("needs_approval");
  const visible = plainText(line);
  expect(visible).toContain("Waiting for approval on Studio Mac");
  // The phase is spoken as text, so the colored dot is never the only signal.
  expect(visible).toContain("Pilot renewal");
  const dot = line.findAll(
    (node) =>
      typeof node.type === "string" && String(node.props.className ?? "").includes("rounded-full")
  )[0]!;
  expect(dot.props["aria-hidden"]).toBe("true");
  tree.unmount();
});

test("a healthy running host adds no extra notice to the thread", () => {
  for (const status of ["running", "idle", "stopped"] as const) {
    const tree = renderNotice(controller({ status }));
    expect(tree.toJSON()).toBeNull();
    tree.unmount();
  }
});

test("offline shows the reason inline and retries through the host", async () => {
  let retries = 0;
  const tree = renderNotice(
    controller({ online: false, offlineReason: "The host went to sleep." }),
    async () => {
      retries += 1;
    }
  );
  const offline = tree.root.findByProps({ "data-testid": "m1-remote-run-offline" });
  expect(plainText(offline)).toContain("The host went to sleep.");
  const retry = tree.root.findByProps({ "data-testid": "m1-remote-run-retry" });
  expect(plainText(retry)).toBe("Retry connection");
  await act(async () => {
    retry.props.onClick();
  });
  expect(retries).toBe(1);
  tree.unmount();

  const fallback = renderNotice(controller({ online: false }));
  expect(plainText(fallback.root.findByProps({ "data-testid": "m1-remote-run-offline" }))).toBe(
    REMOTE_RUN_OFFLINE_FALLBACK
  );
  fallback.unmount();
});

test("snapshot, truncation and failure notes stay inline with readable text", () => {
  const snapshot = renderNotice(
    controller({
      status: "idle",
      snapshotError: "Live session details could not be loaded from the host."
    }),
    async () => {}
  );
  expect(
    plainText(snapshot.root.findByProps({ "data-testid": "m1-remote-run-snapshot-error" }))
  ).toContain("could not be loaded");
  expect(
    plainText(snapshot.root.findByProps({ "data-testid": "m1-remote-run-snapshot-retry" }))
  ).toBe("Retry loading");
  snapshot.unmount();

  const truncated = renderNotice(controller({ status: "idle", truncated: true }));
  expect(plainText(truncated.root.findByProps({ "data-testid": "m1-remote-run-truncated" }))).toBe(
    REMOTE_RUN_TRUNCATED_TEXT
  );
  truncated.unmount();

  const failed = renderNotice(controller({ status: "failed" }));
  const failure = failed.root.findByProps({ "data-testid": "m1-remote-run-failed" });
  expect(plainText(failure)).toBe(REMOTE_RUN_FAILED_TEXT);
  expect(failure.props.role).toBe("alert");
  failed.unmount();

  const coded = renderNotice(
    controller({
      status: "failed",
      lastFailure: { code: "provider_error", message: "The host could not reach the model." }
    })
  );
  expect(plainText(coded.root.findByProps({ "data-testid": "m1-remote-run-failed" }))).toBe(
    "The host could not reach the model."
  );
  coded.unmount();
});

test("a retry failure is reported instead of silently leaving the note", async () => {
  const tree = renderNotice(
    controller({ online: false, offlineReason: "The host went to sleep." }),
    async () => {
      throw new Error("network down");
    }
  );
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-remote-run-retry" }).props.onClick();
  });
  expect(
    plainText(tree.root.findByProps({ "data-testid": "m1-remote-run-action-error" }))
  ).toContain("Retry failed");
  tree.unmount();
});

test("the loading skeleton is announced as loading without drawing a status card", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<RemoteRunSkeleton />);
  });
  const loading = tree.root.findByProps({ "data-testid": "m1-remote-run-loading" });
  expect(loading.props.role).toBe("status");
  expect(loading.props["aria-label"]).toBe(REMOTE_RUN_LOADING_TEXT);
  expect(plainText(loading)).toContain(REMOTE_RUN_LOADING_TEXT);
  tree.unmount();
});
