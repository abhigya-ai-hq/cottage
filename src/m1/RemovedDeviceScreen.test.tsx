import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { FileSaveOutcome } from "@/ports/file";
import { M1ExportSourceContext, type M1ExportSource } from "./export";
import {
  REMOVED_DEVICE_COPY,
  RemovedDeviceScreen,
  type RemovedDeviceScreenProps
} from "./RemovedDeviceScreen";

const CONVERSATION = {
  id: "conversation-1",
  title: "Moving house",
  model: "test-model",
  createdAt: "2026-11-01T08:00:00.000Z",
  messages: []
};

const SOURCE: M1ExportSource = { signedIn: true, authMode: "web", conversations: [CONVERSATION] };

async function render(
  props: Partial<RemovedDeviceScreenProps> = {},
  source: M1ExportSource = SOURCE
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1ExportSourceContext.Provider value={source}>
        <RemovedDeviceScreen
          busy={false}
          onDeleteLocalData={() => {}}
          onRelink={() => {}}
          {...props}
        />
      </M1ExportSourceContext.Provider>
    );
  });
  return root;
}

function text(root: ReactTestRenderer): string {
  const walk = (node: ReactTestInstance | string): string =>
    typeof node === "string" ? node : node.children.map((child) => walk(child)).join(" ");
  return walk(root.root);
}

async function click(root: ReactTestRenderer, testId: string): Promise<void> {
  const node = root.root.findAllByProps({ "data-testid": testId })[0];
  expect(node).toBeDefined();
  await act(async () => {
    node?.props.onClick();
  });
}

test("states what removal did and what stays, then offers the two ways forward", async () => {
  const root = await render({ email: "person@example.test" });
  const rendered = text(root);

  expect(rendered).toContain(REMOVED_DEVICE_COPY);
  expect(rendered).toContain("Linking again doesn't change anything about your account.");
  expect(rendered).toContain("person@example.test");
  expect(rendered).toContain("Moving house");
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-export" }).length).toBeGreaterThan(
    0
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-relink" }).length).toBeGreaterThan(
    0
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-delete" }).length).toBeGreaterThan(
    0
  );
  root.unmount();
});

test("exports the local conversations through the file port", async () => {
  let written: { fileName: string; parts: readonly string[] } | null = null;
  const save = async (file: { fileName: string; parts: readonly string[] }) => {
    written = file;
    return { status: "saved" } as FileSaveOutcome;
  };

  const root = await render({ save });
  await click(root, "m1-removed-export");

  expect(written).not.toBeNull();
  expect(text(root)).toContain("Local threads saved to a file.");
  root.unmount();
});

test("delete local data is confirmed before it clears anything", async () => {
  let deleted = 0;
  const root = await render({ onDeleteLocalData: () => (deleted += 1) });

  await click(root, "m1-removed-delete");
  expect(text(root)).toContain("Delete local data?");
  expect(text(root)).toContain("This deletes every thread saved on this device");
  expect(deleted).toBe(0);

  await click(root, "m1-removed-confirm-button");
  expect(deleted).toBe(1);
  root.unmount();
});

test("linking again names the new identity and does not reuse the old device", async () => {
  let relinked = 0;
  const root = await render({ onRelink: () => (relinked += 1) });

  await click(root, "m1-removed-relink");
  expect(text(root)).toContain("Linking again creates a new device identity");
  expect(relinked).toBe(0);

  await click(root, "m1-removed-confirm-button");
  expect(relinked).toBe(1);
  root.unmount();
});

test("a device with no readable chats says so instead of offering an empty export", async () => {
  const root = await render({}, { signedIn: true, authMode: "web", conversations: null });

  expect(text(root)).toContain("Threads couldn't be read on this device");
  const exportButton = root.root.findByProps({ "data-testid": "m1-removed-export" });
  expect(exportButton.props.disabled).toBe(true);
  root.unmount();
});
