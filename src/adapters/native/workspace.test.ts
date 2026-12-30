import { expect, test } from "bun:test";
import type { WorkspaceEntry, WorkspaceFile } from "@/ports/workspace";
import type { NativeInvoke } from "./m1Session";
import {
  createNativeWorkspacePort,
  INVALID_WORKSPACE_FILE_REPLY,
  INVALID_WORKSPACE_PREVIEW_REPLY,
  INVALID_WORKSPACE_REPLY,
  NATIVE_WORKSPACE_ENTRIES_COMMAND,
  NATIVE_WORKSPACE_PREVIEW_COMMAND,
  NATIVE_WORKSPACE_READ_COMMAND,
  WorkspaceFileReplyError,
  WorkspacePreviewError,
  WorkspaceReplyError
} from "./workspace";

const ENTRIES: readonly WorkspaceEntry[] = [
  { name: "docs", path: "/workspace/docs", isDir: true, size: 0, modifiedMs: 1767225600000 },
  { name: "notes.txt", path: "/workspace/notes.txt", isDir: false, size: 12, modifiedMs: null }
];

function client(outcome: { reply: unknown } | { error: unknown }) {
  const calls: Array<{ command: string; args: unknown }> = [];
  const invoke = (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    if ("error" in outcome) throw outcome.error;
    return outcome.reply;
  }) as unknown as NativeInvoke;
  return { calls, port: createNativeWorkspacePort(invoke) };
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

test("lists a conversation's workspace through the native command", async () => {
  const { calls, port } = client({ reply: ENTRIES });

  expect(await port.list("conversation")).toEqual(ENTRIES);
  expect(calls).toEqual([
    { command: NATIVE_WORKSPACE_ENTRIES_COMMAND, args: { conversationId: "conversation" } }
  ]);
});

test("an empty workspace is an empty listing", async () => {
  const { port } = client({ reply: [] });
  expect(await port.list("conversation")).toEqual([]);
});

test("lists a nested folder through the native command", async () => {
  const { calls, port } = client({ reply: ENTRIES });

  expect(await port.list("conversation", "/workspace/docs")).toEqual(ENTRIES);
  expect(calls).toEqual([
    {
      command: NATIVE_WORKSPACE_ENTRIES_COMMAND,
      args: { conversationId: "conversation", path: "/workspace/docs" }
    }
  ]);
});

test("a root listing sends no path", async () => {
  const { calls, port } = client({ reply: [] });

  await port.list("conversation");
  expect(calls).toEqual([
    { command: NATIVE_WORKSPACE_ENTRIES_COMMAND, args: { conversationId: "conversation" } }
  ]);
});

test("a malformed reply raises the fixed error", async () => {
  const good: WorkspaceEntry = {
    name: "notes.txt",
    path: "/workspace/notes.txt",
    isDir: false,
    size: 1,
    modifiedMs: 1
  };
  const malformed: unknown[] = [
    null,
    {},
    "listing",
    { entries: [] },
    [{ ...good, name: "" }],
    [{ ...good, name: 7 }],
    [{ ...good, path: "" }],
    [{ ...good, path: null }],
    [{ ...good, isDir: "yes" }],
    [{ ...good, size: -1 }],
    [{ ...good, size: 1.5 }],
    [{ ...good, size: Number.NaN }],
    [{ ...good, size: Number.POSITIVE_INFINITY }],
    [{ ...good, size: "1" }],
    [{ ...good, modifiedMs: Number.NaN }],
    [{ ...good, modifiedMs: "1" }],
    [{ ...good, extra: true }],
    [{ name: "notes.txt", path: "/workspace/notes.txt", size: 1, modifiedMs: 1 }]
  ];

  for (const reply of malformed) {
    const error = await failureOf(() => client({ reply }).port.list("conversation"));
    expect(error).toBeInstanceOf(WorkspaceReplyError);
    expect((error as Error).message).toBe(INVALID_WORKSPACE_REPLY);
  }
});

test("a refused listing passes the runtime error through", async () => {
  const { port } = client({ error: "agent-not-started" });
  expect(await failureOf(() => port.list("conversation"))).toBe("agent-not-started");
});

const FILE: WorkspaceFile = {
  name: "notes.txt",
  path: "/workspace/notes.txt",
  text: "hello",
  size: 5,
  truncated: false
};

test("reads one file through the native command", async () => {
  const { calls, port } = client({ reply: FILE });

  expect(await port.read("conversation", "/workspace/notes.txt")).toEqual(FILE);
  expect(calls).toEqual([
    {
      command: NATIVE_WORKSPACE_READ_COMMAND,
      args: { conversationId: "conversation", path: "/workspace/notes.txt" }
    }
  ]);
});

test("an empty file is empty text that is not truncated", async () => {
  const empty: WorkspaceFile = {
    name: "empty.txt",
    path: "/workspace/empty.txt",
    text: "",
    size: 0,
    truncated: false
  };
  const { port } = client({ reply: empty });
  expect(await port.read("conversation", "/workspace/empty.txt")).toEqual(empty);
});

test("a truncated file keeps its whole size", async () => {
  const large: WorkspaceFile = { ...FILE, text: "hello", size: 300_000, truncated: true };
  const { port } = client({ reply: large });
  expect(await port.read("conversation", "/workspace/notes.txt")).toEqual(large);
});

test("a malformed file reply raises the fixed error", async () => {
  const malformed: unknown[] = [
    null,
    {},
    "file",
    [],
    { ...FILE, extra: true },
    { ...FILE, truncated: undefined },
    { name: "notes.txt", path: "/workspace/notes.txt", text: "hello", size: 5 },
    { ...FILE, name: "" },
    { ...FILE, name: 7 },
    { ...FILE, path: "" },
    { ...FILE, path: null },
    { ...FILE, text: null },
    { ...FILE, text: 42 },
    { ...FILE, size: -1 },
    { ...FILE, size: 1.5 },
    { ...FILE, size: Number.NaN },
    { ...FILE, size: Number.POSITIVE_INFINITY },
    { ...FILE, size: "5" },
    { ...FILE, truncated: "yes" },
    { ...FILE, truncated: 1 }
  ];

  for (const reply of malformed) {
    const error = await failureOf(() => client({ reply }).port.read("conversation", "/notes.txt"));
    expect(error).toBeInstanceOf(WorkspaceFileReplyError);
    expect((error as Error).message).toBe(INVALID_WORKSPACE_FILE_REPLY);
    expect((error as Error).message).not.toBe(INVALID_WORKSPACE_REPLY);
  }
});

test("a refused read passes the runtime error through", async () => {
  for (const refusal of ["agent-not-started", "agent-workspace-unavailable"]) {
    const { port } = client({ error: refusal });
    expect(await failureOf(() => port.read("conversation", "/workspace/notes.txt"))).toBe(refusal);
  }
});

const TEXT_PREVIEW = {
  kind: "text",
  name: "notes.txt",
  path: "/workspace/notes.txt",
  size: 5,
  text: "hello",
  truncated: false
} as const;

const IMAGE_PREVIEW = {
  kind: "image",
  name: "chart.png",
  path: "/workspace/chart.png",
  size: 4,
  mimeType: "image/png",
  dataUrl: "data:image/png;base64,iVBORw0KGgo="
} as const;

const PDF_PREVIEW = {
  kind: "pdf",
  name: "report.pdf",
  path: "/workspace/report.pdf",
  size: 12,
  pages: [
    {
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      width: 1200,
      height: 1600
    }
  ],
  pageCount: 12,
  truncatedPages: true
} as const;

test("previews text, images, and PDF pages through the native command", async () => {
  for (const reply of [TEXT_PREVIEW, IMAGE_PREVIEW, PDF_PREVIEW]) {
    const { calls, port } = client({ reply });
    expect(await port.preview("conversation", reply.path)).toEqual(reply);
    expect(calls).toEqual([
      {
        command: NATIVE_WORKSPACE_PREVIEW_COMMAND,
        args: { conversationId: "conversation", path: reply.path }
      }
    ]);
  }
});

test("a malformed preview reply raises the fixed error", async () => {
  const malformed: unknown[] = [
    null,
    {},
    { ...TEXT_PREVIEW, kind: "video" },
    { ...IMAGE_PREVIEW, dataUrl: "https://example.test/chart.png" },
    { ...IMAGE_PREVIEW, mimeType: "" },
    { ...PDF_PREVIEW, pages: [] },
    { ...PDF_PREVIEW, pageCount: 0 },
    { ...PDF_PREVIEW, pages: [{ dataUrl: "data:image/png;base64,x", width: 0, height: 1 }] },
    { ...PDF_PREVIEW, extra: true }
  ];

  for (const reply of malformed) {
    const error = await failureOf(() => client({ reply }).port.preview("conversation", "/w/x"));
    expect(error).toBeInstanceOf(WorkspacePreviewError);
    expect((error as Error).message).toBe(INVALID_WORKSPACE_PREVIEW_REPLY);
  }
});
