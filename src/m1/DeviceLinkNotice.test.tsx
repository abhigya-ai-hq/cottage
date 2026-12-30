import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { DeviceLinkNotice } from "./DeviceLinkNotice";
import type { LinkedDevice } from "./deviceBaseline";

const CHROME: LinkedDevice = {
  deviceId: "device-chrome",
  label: "Chrome on macOS",
  signedAt: "2026-11-12T10:00:00.000Z"
};

const PHONE: LinkedDevice = {
  deviceId: "device-phone",
  label: "Safari on iPhone",
  signedAt: "2026-11-15T10:00:00.000Z"
};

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

/** Rendered text with adjacent nodes joined, so split sentences match. */
function text(root: ReactTestRenderer): string {
  return collect(root.toJSON());
}

test("one linked device names itself and its date", () => {
  const root = render(
    <DeviceLinkNotice
      newDevices={[CHROME]}
      unverifiedDeviceIds={[]}
      unverifiedCount={0}
      onReviewDevices={() => {}}
    />
  );
  const copy = text(root);

  expect(copy).toContain('A device identifying itself as "Chrome on macOS" was linked on 12 Nov.');
  expect(copy).toContain("If this wasn't you, review your devices.");
  expect(root.root.findByProps({ "data-testid": "m1-device-link-notice" }).props.role).toBe(
    "status"
  );
});

test("several linked devices are counted instead of listed", () => {
  const root = render(
    <DeviceLinkNotice newDevices={[CHROME, PHONE]} unverifiedDeviceIds={[]} unverifiedCount={0} />
  );
  expect(text(root)).toContain("2 new devices were linked recently.");
});

test("a missing label still produces a complete sentence", () => {
  const root = render(
    <DeviceLinkNotice
      newDevices={[{ ...CHROME, label: null }]}
      unverifiedDeviceIds={[]}
      unverifiedCount={0}
    />
  );
  expect(text(root)).toContain("A new device was linked on 12 Nov.");
});

test("unverified records use the stronger alert and never a name", () => {
  const root = render(
    <DeviceLinkNotice
      newDevices={[CHROME]}
      unverifiedDeviceIds={["tampered", "other"]}
      unverifiedCount={2}
    />
  );
  const node = root.root.findByProps({ "data-testid": "m1-device-link-notice" });

  expect(node.props.role).toBe("alert");
  expect(node.props["data-tone"]).toBe("danger");
  expect(text(root)).toContain(
    "2 devices in your list couldn't be verified, which may mean someone changed them."
  );
  expect(text(root)).toContain("Chrome on macOS");
});

test("the danger count is rows, not deduped ids", () => {
  const root = render(
    <DeviceLinkNotice
      newDevices={[]}
      unverifiedDeviceIds={["unknown-device"]}
      unverifiedCount={3}
    />
  );
  expect(text(root)).toContain("3 devices in your list couldn't be verified");
});

test("dismiss hides this set but a later device brings the notice back", () => {
  const root = render(
    <DeviceLinkNotice
      newDevices={[CHROME]}
      unverifiedDeviceIds={[]}
      unverifiedCount={0}
      onReviewDevices={() => {}}
    />
  );

  act(() => {
    root.root.findByProps({ "data-testid": "m1-device-link-notice-dismiss" }).props.onClick();
  });
  expect(root.toJSON()).toBeNull();

  act(() => {
    root.update(
      <DeviceLinkNotice
        newDevices={[CHROME, PHONE]}
        unverifiedDeviceIds={[]}
        unverifiedCount={0}
        onReviewDevices={() => {}}
      />
    );
  });
  expect(text(root)).toContain("2 new devices were linked recently.");
});

test("the review action is the only route and is omitted when unavailable", () => {
  let reviewed = 0;
  const root = render(
    <DeviceLinkNotice
      newDevices={[CHROME]}
      unverifiedDeviceIds={[]}
      unverifiedCount={0}
      onReviewDevices={() => {
        reviewed += 1;
      }}
    />
  );

  act(() => {
    root.root.findByProps({ "data-testid": "m1-device-link-notice-review" }).props.onClick();
  });
  expect(reviewed).toBe(1);

  const withoutAction = render(
    <DeviceLinkNotice newDevices={[CHROME]} unverifiedDeviceIds={[]} unverifiedCount={0} />
  );
  expect(
    withoutAction.root.findAllByProps({
      "data-testid": "m1-device-link-notice-review"
    })
  ).toHaveLength(0);
});

test("an empty notice renders nothing", () => {
  const root = render(
    <DeviceLinkNotice newDevices={[]} unverifiedDeviceIds={[]} unverifiedCount={0} />
  );
  expect(root.toJSON()).toBeNull();
});
