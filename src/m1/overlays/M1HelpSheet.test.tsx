import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { FilePayload, FileSaveOutcome } from "@/ports/file";
import { APP_LICENSE, APP_NAME, APP_VERSION, LEGAL_DOCS } from "../legal/legalDocs";
import { M1HelpSheet } from "./M1HelpSheet";

function renderHelp(overrides: Partial<Parameters<typeof M1HelpSheet>[0]> = {}): {
  root: ReactTestRenderer;
  calls: string[];
  update: (next?: Partial<Parameters<typeof M1HelpSheet>[0]>) => void;
} {
  const calls: string[] = [];
  let root!: ReactTestRenderer;

  const element = (next: Partial<Parameters<typeof M1HelpSheet>[0]> = {}) => (
    <M1HelpSheet
      open
      onOpenChange={(open) => calls.push(`open:${open}`)}
      onOpenSecurity={() => calls.push("security")}
      {...overrides}
      {...next}
    />
  );

  const options = {
    createNodeMock: (element: ReactElement) => {
      const props = element.props as Record<string, unknown>;
      return {
        focus: () => calls.push(`focus:${String(props["data-testid"] ?? "node")}`),
        blur: () => {},
        getAttribute: () => null,
        setAttribute: () => {},
        removeAttribute: () => {},
        querySelectorAll: () => [],
        contains: () => false
      };
    }
  };

  act(() => {
    root = create(element(), options);
  });

  return {
    root,
    calls,
    update: (next = {}) => {
      act(() => {
        root.update(element(next));
      });
    }
  };
}

test("help is absent until asked for", () => {
  const { root } = renderHelp({ open: false });
  expect(root.root.findAllByProps({ role: "dialog" })).toHaveLength(0);
  root.unmount();
});

test("help names the shortcuts this build actually binds", () => {
  const { root } = renderHelp();
  const dialog = root.root.findByProps({ role: "dialog" });
  const text = JSON.stringify(root.toJSON());
  expect(dialog.props["aria-modal"]).toBe("true");

  expect(text).toContain("Help & about");
  expect(text).toContain("Keyboard shortcuts");
  expect(text).toContain("Command menu");
  expect(text).toContain("Enter");
  expect(text).toContain("Shift");
  expect(text).toContain("Esc");
  expect(text).toContain("Stop a reply");
  expect(text).toContain("Security & privacy");
  expect(text).toContain("Cottage");
  root.unmount();
});

test("the security details action carries press feedback", () => {
  const { root } = renderHelp();
  expect(root.root.findByProps({ "data-testid": "m1-help-security" }).props.className).toContain(
    "m1-press"
  );
  root.unmount();
});

test("security details closes help before the trust dialog opens", () => {
  const { root, calls } = renderHelp();
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-security" }).props.onClick();
  });
  expect(calls.filter((call) => call !== "focus:m1-help-sheet")).toEqual([
    "open:false",
    "security"
  ]);
  root.unmount();
});

test("about names the app, version, license, and every bundled legal document", () => {
  const { root } = renderHelp();
  const text = JSON.stringify(root.toJSON());
  expect(text).toContain(`${APP_NAME} ${APP_VERSION} · ${APP_LICENSE} License`);
  expect(root.root.findByProps({ "data-testid": "m1-help-legal" })).toBeDefined();
  for (const doc of LEGAL_DOCS) {
    expect(root.root.findByProps({ "data-testid": `m1-help-legal-${doc.id}` })).toBeDefined();
    expect(text).toContain(doc.title);
  }
  root.unmount();
});

test("a legal document opens in place and Back returns to help", () => {
  const { root } = renderHelp();
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-license" }).props.onClick();
  });
  const body = root.root.findByProps({ "data-testid": "m1-help-legal-text" });
  expect(body.props.children).toContain("MIT License");
  expect(JSON.stringify(root.toJSON())).toContain("Cottage license");
  expect(JSON.stringify(root.toJSON())).not.toContain("Keyboard shortcuts");

  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-back" }).props.onClick();
  });
  expect(JSON.stringify(root.toJSON())).toContain("Keyboard shortcuts");
  root.unmount();
});

test("opening a legal document moves focus to Back and restores the originating row", () => {
  const { root, calls } = renderHelp();
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-notice" }).props.onClick();
  });
  expect(calls).toContain("focus:m1-help-legal-back");

  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-back" }).props.onClick();
  });
  expect(calls).toContain("focus:m1-help-legal-notice");
  expect(calls[calls.length - 1]).toBe("focus:m1-help-legal-notice");
  root.unmount();
});

test("reopening the sheet starts on the help view, not the last document", () => {
  const { root, update } = renderHelp();
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-license" }).props.onClick();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-help-legal-text" })).toHaveLength(1);

  update({ open: false });
  update({ open: true });
  expect(root.root.findAllByProps({ "data-testid": "m1-help-legal-text" })).toHaveLength(0);
  expect(JSON.stringify(root.toJSON())).toContain("Keyboard shortcuts");
  root.unmount();
});

test("a save that finishes after navigating does not paint on the new view", async () => {
  let settle!: (outcome: FileSaveOutcome) => void;
  const pending = new Promise<FileSaveOutcome>((resolve) => {
    settle = resolve;
  });
  const { root } = renderHelp({ save: () => pending });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-license" }).props.onClick();
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-save" }).props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-help-legal-save" }).props["aria-busy"]).toBe(
    true
  );

  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-back" }).props.onClick();
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-notice" }).props.onClick();
  });
  await act(async () => {
    settle({ status: "saved" });
    await pending;
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-help-legal-notice" })).toHaveLength(0);
  const save = root.root.findByProps({ "data-testid": "m1-help-legal-save" });
  expect(save.props.disabled).toBe(false);
  expect(save.props["aria-busy"]).toBe(false);
  root.unmount();
});

test("saving a legal document sends the tracked text through the file port", async () => {
  const files: FilePayload[] = [];
  let result: FileSaveOutcome = { status: "saved" };
  const { root } = renderHelp({
    save: async (file) => {
      files.push(file);
      return result;
    }
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-thirdParty" }).props.onClick();
  });
  const save = () => root.root.findByProps({ "data-testid": "m1-help-legal-save" });
  await act(async () => {
    await save().props.onClick();
  });

  expect(files).toHaveLength(1);
  expect(files[0]?.fileName).toBe("THIRD_PARTY_NOTICES.md");
  expect(files[0]?.mime).toContain("text/markdown");
  expect(files[0]?.parts.join("")).toContain("# Third-party notices");
  expect(root.root.findByProps({ "data-testid": "m1-help-legal-notice" }).props.children).toBe(
    "Saved THIRD_PARTY_NOTICES.md."
  );

  result = { status: "cancelled" };
  await act(async () => {
    await save().props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-help-legal-notice" }).props.children).toBe(
    "Save cancelled. Nothing was written."
  );
  root.unmount();
});

test("a failed legal document save says so without claiming one", async () => {
  const { root } = renderHelp({
    save: async () => ({ status: "failed", reason: "The file couldn't be written." })
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-license" }).props.onClick();
  });
  await act(async () => {
    await root.root.findByProps({ "data-testid": "m1-help-legal-save" }).props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-help-legal-notice" }).props.children).toBe(
    "The file couldn't be written."
  );
  root.unmount();
});

test("the feedback row is absent when no feedback handler is passed", () => {
  const { root } = renderHelp();
  expect(root.root.findAllByProps({ "data-testid": "m1-help-feedback" })).toHaveLength(0);
  expect(JSON.stringify(root.toJSON())).not.toContain("Send feedback");
  root.unmount();
});

test("send feedback closes help and calls the handler with press feedback", () => {
  const events: string[] = [];
  const { root } = renderHelp({
    onOpenChange: (open) => events.push(`open:${open}`),
    onSendFeedback: () => events.push("feedback")
  });
  const row = root.root.findByProps({ "data-testid": "m1-help-feedback" });
  expect(row.props.className).toContain("m1-press");
  expect(JSON.stringify(root.toJSON())).toContain("Report a bug or ask for a feature or app.");
  act(() => {
    row.props.onClick();
  });
  expect(events).toEqual(["open:false", "feedback"]);
  root.unmount();
});

test("the save action is absent when the realm has no file port", () => {
  const { root } = renderHelp();
  act(() => {
    root.root.findByProps({ "data-testid": "m1-help-legal-license" }).props.onClick();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-help-legal-save" })).toHaveLength(0);
  root.unmount();
});
