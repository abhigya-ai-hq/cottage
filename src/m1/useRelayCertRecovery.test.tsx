import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useRelayCertRecovery } from "./useRelayCertRecovery";

function Harness({
  relayFailed,
  identityKey = "owner-a",
  refresh,
  now
}: {
  relayFailed: boolean;
  identityKey?: string;
  refresh: () => void;
  now: () => number;
}) {
  useRelayCertRecovery({ relayFailed, identityKey, refresh, now, minIntervalMs: 30_000 });
  return null;
}

function render(element: ReactElement): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(element);
  });
  return root;
}

test("a relay failure forces one certificate refresh, throttled across closes", () => {
  let now = 1_000;
  let refreshes = 0;
  const refresh = () => {
    refreshes += 1;
  };
  const root = render(<Harness relayFailed={false} refresh={refresh} now={() => now} />);
  expect(refreshes).toBe(0);

  // The browser cannot read 401/403 from a WebSocket close; the close itself is
  // the trigger.
  act(() => {
    root.update(<Harness relayFailed refresh={refresh} now={() => now} />);
  });
  expect(refreshes).toBe(1);

  // A failing relay that reconnects and closes again inside the window must not
  // turn into a mint loop.
  act(() => {
    root.update(<Harness relayFailed={false} refresh={refresh} now={() => now} />);
  });
  act(() => {
    root.update(<Harness relayFailed refresh={refresh} now={() => now} />);
  });
  expect(refreshes).toBe(1);

  now += 30_001;
  act(() => {
    root.update(<Harness relayFailed={false} refresh={refresh} now={() => now} />);
  });
  act(() => {
    root.update(<Harness relayFailed refresh={refresh} now={() => now} />);
  });
  expect(refreshes).toBe(2);

  act(() => root.unmount());
});

test("the throttle belongs to one account, so a second account within the window still mints", () => {
  let now = 1_000;
  const refreshes: string[] = [];
  let current = "owner-a";
  const refresh = () => {
    refreshes.push(current);
  };
  const view = (relayFailed: boolean, identityKey: string) => (
    <Harness
      relayFailed={relayFailed}
      identityKey={identityKey}
      refresh={refresh}
      now={() => now}
    />
  );

  const root = render(view(false, "owner-a"));
  act(() => {
    root.update(view(true, "owner-a"));
  });
  expect(refreshes).toEqual(["owner-a"]);

  // A close on the first account must not swallow the new owner's first mint:
  // it is a different identity with its own certificate.
  now += 5_000;
  current = "owner-b";
  act(() => {
    root.update(view(true, "owner-b"));
  });
  expect(refreshes).toEqual(["owner-a", "owner-b"]);

  // The throttle still applies within the new identity.
  act(() => {
    root.update(view(false, "owner-b"));
  });
  act(() => {
    root.update(view(true, "owner-b"));
  });
  expect(refreshes).toEqual(["owner-a", "owner-b"]);

  act(() => root.unmount());
});
