import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { WorkspaceEntry, WorkspacePreview } from "@/ports/workspace";
import { ChatFilesSheet, type ChatFilePreview, type ChatFilesSheetProps } from "./ChatFilesSheet";

const NOTES: WorkspaceEntry = {
  name: "renewal-notes.md",
  path: "/workspace/chat-renewal/renewal-notes.md",
  isDir: false,
  size: 5120,
  modifiedMs: null
};

const FOLDER: WorkspaceEntry = {
  name: "drafts",
  path: "/workspace/chat-renewal/drafts",
  isDir: true,
  size: 0,
  modifiedMs: null
};

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function renderSheet(overrides: Partial<ChatFilesSheetProps> = {}) {
  const calls: string[] = [];
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <ChatFilesSheet
        open
        onOpenChange={(open) => calls.push(`open:${open}`)}
        entries={[NOTES, FOLDER]}
        state="ready"
        notice={null}
        onOpen={(entry) => calls.push(`file:${entry.path}`)}
        onReveal={(entry) => calls.push(`reveal:${entry.path}`)}
        onRefresh={() => calls.push("refresh")}
        trail={[]}
        onFilesBack={() => calls.push("back-folder")}
        onFilesCrumb={(index) => calls.push(`crumb:${index}`)}
        {...overrides}
      />
    );
  });
  return { root, calls };
}

test("a chat's files list one level, with a size for a file and none for a folder", () => {
  const { root, calls } = renderSheet();

  const rows = root.root.findAllByProps({ "data-testid": "m1-chat-file" });
  expect(rows).toHaveLength(2);

  expect(textOf(rows[0]!)).toContain("renewal-notes.md");
  expect(textOf(rows[0]!)).toContain("5 KB");
  expect(textOf(rows[1]!)).toContain("drafts");
  expect(textOf(rows[1]!)).not.toContain("0 B");

  // Pressing the row opens; the secondary control reveals. Both carry the path
  // the listing reported, never a name reassembled here.
  act(() => root.root.findByProps({ "aria-label": "Open renewal-notes.md" }).props.onClick());
  act(() => root.root.findByProps({ "aria-label": "Show drafts in folder" }).props.onClick());
  expect(calls).toEqual([`file:${NOTES.path}`, `reveal:${FOLDER.path}`]);

  root.unmount();
});

test("the sheet names the surface and its folder context", () => {
  const { root } = renderSheet({ entries: [], state: "ready" });
  const sheet = root.root.findByProps({ "data-testid": "m1-chat-files-sheet" });

  const title = sheet.findAll((node) => typeof node.type === "string" && node.type === "h2")[0];
  expect(title ? textOf(title) : "").toBe("Files from this chat");
  expect(textOf(sheet)).toContain("Browse this chat's folder.");

  root.unmount();
});

test("an empty folder says so, and shares the sentence with nothing else", () => {
  const { root } = renderSheet({ entries: [], state: "ready" });

  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-empty" }))).toBe(
    "No files yet. Files the agent writes in this chat appear here."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-unavailable" })).toHaveLength(0);

  root.unmount();
});

test("a nested empty folder says it is empty", () => {
  const { root } = renderSheet({
    entries: [],
    state: "ready",
    trail: [{ name: "drafts", path: "/workspace/chat-renewal/drafts" }]
  });

  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-empty" }))).toBe(
    "This folder is empty."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-unavailable" })).toHaveLength(0);

  root.unmount();
});

test("a refused nested folder keeps the trail and says so", () => {
  const { root } = renderSheet({
    entries: null,
    state: "unavailable",
    trail: [{ name: "drafts", path: "/workspace/chat-renewal/drafts" }]
  });

  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-unavailable" }))).toBe(
    "That folder could not be read."
  );
  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-breadcrumb" }))).toContain(
    "drafts"
  );

  root.unmount();
});

test("the breadcrumb returns one level or jumps to an earlier folder", () => {
  const { root, calls } = renderSheet({
    entries: [],
    state: "ready",
    trail: [
      { name: "drafts", path: "/workspace/chat-renewal/drafts" },
      { name: "2026", path: "/workspace/chat-renewal/drafts/2026" }
    ]
  });

  act(() =>
    root.root.findByProps({ "data-testid": "m1-chat-files-breadcrumb-back" }).props.onClick()
  );
  expect(calls).toEqual(["back-folder"]);

  act(() =>
    root.root.findByProps({ "data-testid": "m1-chat-files-breadcrumb-crumb-0" }).props.onClick()
  );
  expect(calls).toEqual(["back-folder", "crumb:0"]);

  act(() =>
    root.root.findByProps({ "data-testid": "m1-chat-files-breadcrumb-root" }).props.onClick()
  );
  expect(calls).toEqual(["back-folder", "crumb:0", "crumb:-1"]);

  root.unmount();
});

test("an unavailable folder is one quiet sentence, and loading is another", () => {
  const unavailable = renderSheet({ entries: null, state: "unavailable" });
  expect(
    textOf(unavailable.root.root.findByProps({ "data-testid": "m1-chat-files-unavailable" }))
  ).toBe("This chat's files aren't on this device.");
  unavailable.root.unmount();

  const loading = renderSheet({ entries: null, state: "loading" });
  expect(textOf(loading.root.root.findByProps({ "data-testid": "m1-chat-files-loading" }))).toBe(
    "Reading the folder…"
  );
  expect(loading.root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(0);
  loading.root.unmount();
});

test("a refused open is announced in the sheet, over the list it refused from", () => {
  const { root } = renderSheet({ notice: "That could not be opened." });

  const notice = root.root.findByProps({ "data-testid": "m1-chat-files-notice" });
  expect(notice.props.role).toBe("status");
  expect(textOf(notice)).toBe("That could not be opened.");
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);

  root.unmount();
});

test("closing the sheet returns focus to the control that opened it", () => {
  const focused: string[] = [];
  const trigger = {
    focus: () => focused.push("files")
  } as unknown as HTMLElement;
  const returnFocusRef = { current: trigger };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <ChatFilesSheet
        open
        onOpenChange={() => {}}
        entries={[NOTES]}
        state="ready"
        notice={null}
        onOpen={() => {}}
        onReveal={() => {}}
        onRefresh={() => {}}
        returnFocusRef={returnFocusRef}
      />
    );
  });

  act(() => {
    root.update(
      <ChatFilesSheet
        open={false}
        onOpenChange={() => {}}
        entries={[NOTES]}
        state="ready"
        notice={null}
        onOpen={() => {}}
        onReveal={() => {}}
        onRefresh={() => {}}
        returnFocusRef={returnFocusRef}
      />
    );
  });

  expect(focused).toEqual(["files"]);
  act(() => root.unmount());
});

test("the footer offers a refresh that does not close the sheet", () => {
  const { root, calls } = renderSheet();
  act(() => root.root.findByProps({ "data-testid": "m1-chat-files-refresh" }).props.onClick());
  expect(calls).toEqual(["refresh"]);
  root.unmount();
});

type PreviewOverrides = Partial<Omit<ChatFilePreview, "file">> & {
  file?: WorkspacePreview | null;
  text?: string | null;
  truncated?: boolean;
};

test("the panel resize handle steps and clamps with the keyboard", () => {
  const widths: number[] = [];
  const { root } = renderSheet({
    width: 480,
    onWidthChange: (width) => widths.push(width)
  });
  const handle = root.root.findByProps({ "data-testid": "m1-chat-files-resize" });
  const press = (key: string) =>
    act(() => handle.props.onKeyDown({ key, preventDefault: () => {} }));

  press("ArrowLeft");
  press("ArrowRight");
  press("Home");
  press("End");
  expect(widths).toEqual([496, 464, 360, 720]);
  root.unmount();
});

function previewOf(overrides: PreviewOverrides = {}): ChatFilePreview {
  const {
    text = "# Renewal notes\n\nClause 4.2 stands.",
    truncated = false,
    file,
    ...rest
  } = overrides;
  return {
    name: NOTES.name,
    path: NOTES.path,
    size: NOTES.size,
    file:
      file !== undefined
        ? file
        : text === null
          ? null
          : {
              kind: "text",
              name: NOTES.name,
              path: NOTES.path,
              size: NOTES.size,
              text,
              truncated
            },
    state: "ready",
    notice: null,
    onBack: () => {},
    onOpenExternally: () => {},
    ...rest
  };
}

test("a file row previews in place when the shell provides one, and a folder still opens", () => {
  const { root, calls } = renderSheet({
    onPreview: (entry) => calls.push(`preview:${entry.path}`)
  });

  expect(root.root.findAllByProps({ "aria-label": "Open renewal-notes.md" })).toHaveLength(0);
  act(() => root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick());
  act(() => root.root.findByProps({ "aria-label": "Open drafts" }).props.onClick());
  act(() =>
    root.root.findByProps({ "aria-label": "Show renewal-notes.md in folder" }).props.onClick()
  );

  expect(calls).toEqual([`preview:${NOTES.path}`, `file:${FOLDER.path}`, `reveal:${NOTES.path}`]);
  root.unmount();
});

test("a preview names the file, says it is read-only, and offers one way out", () => {
  const { root } = renderSheet({ preview: previewOf() });
  const sheet = root.root.findByProps({ "data-testid": "m1-chat-files-sheet" });

  const title = sheet.findAll((node) => typeof node.type === "string" && node.type === "h2")[0];
  expect(title ? textOf(title) : "").toBe("renewal-notes.md");
  expect(textOf(sheet)).toContain("Read-only preview.");
  expect(textOf(sheet)).not.toContain("Browse this chat's folder.");

  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-refresh" })).toHaveLength(0);
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-chat-files-open"
    )
  ).toHaveLength(1);
  expect(root.root.findAllByProps({ "aria-label": "Preview renewal-notes.md" })).toHaveLength(0);

  root.unmount();
});

test("back returns to the list and Open draws the file outside", () => {
  const { root, calls } = renderSheet({
    preview: previewOf({
      onBack: () => calls.push("back"),
      onOpenExternally: () => calls.push("open-external")
    })
  });

  act(() => root.root.findByProps({ "data-testid": "m1-chat-files-back" }).props.onClick());
  act(() => root.root.findByProps({ "data-testid": "m1-chat-files-open" }).props.onClick());

  expect(calls).toEqual(["back", "open-external"]);
  root.unmount();
});

test("the preview names the exact path and the file it draws", () => {
  const { root } = renderSheet({ preview: previewOf() });

  const path = root.root.findByProps({ "data-testid": "m1-chat-files-preview-path" });
  expect(textOf(path)).toBe(NOTES.path);
  expect(path.props.title).toBe(NOTES.path);
  expect(path.props.className).toContain("text-m1-sm");

  const pre = root.root.findByProps({ "data-testid": "m1-chat-files-preview-text" });
  expect(pre.type).toBe("pre");
  expect(pre.props.tabIndex).toBe(0);
  expect(pre.props["aria-label"]).toBe("Preview of renewal-notes.md");
  // Plain text: no markdown, no highlighting, the file's own characters.
  expect(textOf(pre)).toBe("# Renewal notes\n\nClause 4.2 stands.");
  expect(
    root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-truncated" })
  ).toHaveLength(0);

  root.unmount();
});

test("an image preview draws the file as an image", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const { root } = renderSheet({
    preview: previewOf({
      name: "chart.png",
      path: "/workspace/chat-renewal/chart.png",
      file: {
        kind: "image",
        name: "chart.png",
        path: "/workspace/chat-renewal/chart.png",
        size: 4,
        mimeType: "image/png",
        dataUrl
      }
    })
  });

  const image = root.root.findByProps({ "data-testid": "m1-chat-files-preview-image" });
  expect(image.type).toBe("img");
  expect(image.props.src).toBe(dataUrl);
  expect(image.props.alt).toBe("chart.png");
  root.unmount();
});

test("a PDF preview stacks its pages and says how many were shown", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const { root } = renderSheet({
    preview: previewOf({
      name: "report.pdf",
      path: "/workspace/chat-renewal/report.pdf",
      file: {
        kind: "pdf",
        name: "report.pdf",
        path: "/workspace/chat-renewal/report.pdf",
        size: 12,
        pages: [
          { dataUrl, width: 1200, height: 1600 },
          { dataUrl: `${dataUrl}2`, width: 1200, height: 1600 }
        ],
        pageCount: 12,
        truncatedPages: true
      }
    })
  });

  expect(
    root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-pdf-page" })
  ).toHaveLength(2);
  expect(
    textOf(root.root.findByProps({ "data-testid": "m1-chat-files-preview-truncated-pages" }))
  ).toBe("Showing the first 2 of 12 pages.");
  root.unmount();
});

test("a loading read says so and keeps Open in reach", () => {
  const { root } = renderSheet({ preview: previewOf({ state: "loading", text: null }) });

  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-preview-loading" }))).toBe(
    "Reading the file…"
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-chat-files-open"
    )
  ).toHaveLength(1);

  root.unmount();
});

test("an unavailable preview says why in one line, or falls back to its own sentence", () => {
  const refused = renderSheet({ preview: previewOf({ state: "unavailable", text: null }) });
  expect(
    textOf(refused.root.root.findByProps({ "data-testid": "m1-chat-files-preview-unavailable" }))
  ).toBe("This file can't be shown here. Open it instead.");
  refused.root.unmount();

  const explained = renderSheet({
    preview: previewOf({ state: "unavailable", text: null, notice: "This file is not text." })
  });
  expect(
    textOf(explained.root.root.findByProps({ "data-testid": "m1-chat-files-preview-unavailable" }))
  ).toBe("This file is not text.");
  expect(
    explained.root.root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-chat-files-open"
    )
  ).toHaveLength(1);
  explained.root.unmount();
});

test("an empty file says so instead of drawing an empty box", () => {
  const { root } = renderSheet({ preview: previewOf({ text: "" }) });

  expect(textOf(root.root.findByProps({ "data-testid": "m1-chat-files-preview-empty" }))).toBe(
    "This file is empty."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);

  root.unmount();
});

test("a truncated read says how much it showed, below the text", () => {
  const { root } = renderSheet({ preview: previewOf({ truncated: true }) });

  const note = root.root.findByProps({ "data-testid": "m1-chat-files-preview-truncated" });
  expect(textOf(note)).toBe("Showing the first 256 KB.");

  // The note follows the text, and the text still holds what was read.
  const body = root.root.findByProps({ "data-testid": "m1-chat-files-sheet" });
  const order = body
    .findAll(
      (node) =>
        node.type === "pre" ||
        (node.type === "p" && node.props["data-testid"] === "m1-chat-files-preview-truncated")
    )
    .map((node) => node.type);
  expect(order).toEqual(["pre", "p"]);

  root.unmount();
});

test("the preview keeps a 44px target for its rows and its back control", () => {
  const list = renderSheet({ onPreview: () => {} });
  const row = list.root.root.findAllByProps({ "data-testid": "m1-chat-file" })[0]!;
  expect(row.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.className).toContain(
    "min-h-11"
  );
  list.root.unmount();

  const preview = renderSheet({ preview: previewOf() });
  const back = preview.root.root.find(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-chat-files-back"
  );
  expect(back.props.className).toContain("after:min-h-11");
  preview.root.unmount();
});

test("an image preview opens larger in the media viewer", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const { root } = renderSheet({
    preview: previewOf({
      name: "chart.png",
      path: "/workspace/chat-renewal/chart.png",
      file: {
        kind: "image",
        name: "chart.png",
        path: "/workspace/chat-renewal/chart.png",
        size: 4,
        mimeType: "image/png",
        dataUrl
      }
    })
  });

  const trigger = root.root.findByProps({ "aria-label": "View chart.png larger" });
  expect(trigger.type).toBe("button");
  act(() => trigger.props.onClick());

  const viewer = root.root.findByProps({ "data-testid": "m1-media-viewer" });
  expect(viewer.props.role).toBe("dialog");
  const image = viewer.findByProps({ "data-testid": "m1-media-viewer-image" });
  expect(image.props.src).toBe(dataUrl);
  expect(image.props.alt).toBe("chart.png");

  act(() => viewer.findByProps({ "aria-label": "Close" }).props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-media-viewer" }).props["data-state"]).toBe(
    "closed"
  );
  root.unmount();
});

test("a PDF page opens larger and the viewer pages through the pages", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const { root } = renderSheet({
    preview: previewOf({
      name: "report.pdf",
      path: "/workspace/chat-renewal/report.pdf",
      file: {
        kind: "pdf",
        name: "report.pdf",
        path: "/workspace/chat-renewal/report.pdf",
        size: 12,
        pages: [
          { dataUrl, width: 1200, height: 1600 },
          { dataUrl: `${dataUrl}2`, width: 1200, height: 1600 }
        ],
        pageCount: 12,
        truncatedPages: true
      }
    })
  });

  const trigger = root.root.findByProps({ "aria-label": "View report.pdf, page 1 larger" });
  act(() => trigger.props.onClick());

  const viewer = root.root.findByProps({ "data-testid": "m1-media-viewer" });
  expect(viewer.findByProps({ "data-testid": "m1-media-viewer-image" }).props.src).toBe(dataUrl);
  expect(textOf(viewer)).toContain("Page 1 of 2");
  expect(viewer.findByProps({ "data-testid": "m1-media-viewer-previous" }).props.disabled).toBe(
    true
  );

  act(() => viewer.findByProps({ "data-testid": "m1-media-viewer-next" }).props.onClick());
  expect(viewer.findByProps({ "data-testid": "m1-media-viewer-image" }).props.src).toBe(
    `${dataUrl}2`
  );
  expect(textOf(viewer)).toContain("Page 2 of 2");
  root.unmount();
});
