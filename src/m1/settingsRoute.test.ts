import { expect, test } from "bun:test";
import {
  SETTINGS_PATH,
  ensureSettingsEntry,
  leaveSettingsEntry,
  parseSettingsEntry,
  pushSettingsEntry,
  registerSettingsOpener,
  requestSettings,
  settingsUrl,
  type SettingsHistory
} from "./settingsRoute";

type FakeHistory = SettingsHistory & { readonly calls: string[] };

function fakeHistory(options: { state?: unknown; length?: number } = {}): FakeHistory {
  const calls: string[] = [];
  return {
    state: options.state ?? null,
    length: options.length ?? 1,
    calls,
    pushState: (_data, _unused, url) => {
      calls.push(`push:${url}`);
    },
    replaceState: (_data, _unused, url) => {
      calls.push(`replace:${url}`);
    },
    back: () => {
      calls.push("back");
    }
  };
}

test("reads /settings, its trailing slash, and a section anchor", () => {
  expect(parseSettingsEntry({ pathname: "/settings", hash: "" })).toEqual({
    open: true,
    anchor: null
  });
  expect(parseSettingsEntry({ pathname: "/settings/", hash: "" })).toEqual({
    open: true,
    anchor: null
  });
  expect(parseSettingsEntry({ pathname: "/settings", hash: "#data" })).toEqual({
    open: true,
    anchor: "data"
  });
});

test("every other path is the chat, including a settings subpath", () => {
  for (const pathname of ["/", "/device", "/sessions", "/settings/export", "/settings-old"]) {
    expect(parseSettingsEntry({ pathname, hash: "#data" })).toEqual({
      open: false,
      anchor: null
    });
  }
});

test("an empty hash is no anchor, not an empty section id", () => {
  expect(parseSettingsEntry({ pathname: "/settings", hash: "#" }).anchor).toBeNull();
});

test("builds the address for a route and keeps the anchor out of it when absent", () => {
  expect(settingsUrl(null)).toBe(SETTINGS_PATH);
  expect(settingsUrl("")).toBe(SETTINGS_PATH);
  expect(settingsUrl("data")).toBe(`${SETTINGS_PATH}#data`);
});

test("opening from the chat pushes one settings entry", () => {
  const history = fakeHistory({ state: { m1: "chat" }, length: 2 });
  pushSettingsEntry(null, history);
  expect(history.calls).toEqual(["push:/settings"]);
});

test("changing the anchor of an open page replaces instead of stacking", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 3 });
  pushSettingsEntry("data", history);
  expect(history.calls).toEqual(["replace:/settings#data"]);
});

test("a cold load seeds a chat entry beneath the page", () => {
  const history = fakeHistory({ state: null, length: 1 });
  ensureSettingsEntry({ pathname: "/settings", hash: "#data" }, history);
  // The loaded entry becomes the chat, then settings goes on top with the
  // anchor intact. Back now returns to the chat instead of leaving the app.
  expect(history.calls).toEqual(["replace:/", "push:/settings#data"]);
});

test("seeding is a no-op when settings already owns the entry", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 2 });
  ensureSettingsEntry({ pathname: "/settings", hash: "" }, history);
  expect(history.calls).toEqual([]);
});

test("seeding is a no-op outside the settings route", () => {
  const history = fakeHistory();
  ensureSettingsEntry({ pathname: "/", hash: "" }, history);
  expect(history.calls).toEqual([]);
});

test("leaving goes back so Forward still reopens the page", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 2 });
  expect(leaveSettingsEntry(history, false)).toBe("back");
  expect(history.calls).toEqual(["back"]);
});

test("leaving replaces the address when there is no chat entry beneath", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 1 });
  expect(leaveSettingsEntry(history, false)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
});

test("leaving from the chat is a no-op on the stack", () => {
  const history = fakeHistory({ state: { m1: "chat" }, length: 2 });
  expect(leaveSettingsEntry(history, false)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
});

test("on Android leaving mirrors the chat address without traversing", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 2 });
  expect(leaveSettingsEntry(history, true)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
  expect(history.calls).not.toContain("back");
});

test("a state in the shell can open the page the chat owns", () => {
  const opened: (string | null)[] = [];
  // Another test file may have left a mounted chat's opener registered.
  const clear = registerSettingsOpener(() => {});
  clear();
  expect(requestSettings()).toBe(false);

  const unregister = registerSettingsOpener((anchor) => opened.push(anchor));
  expect(requestSettings()).toBe(true);
  expect(requestSettings("data")).toBe(true);
  expect(opened).toEqual([null, "data"]);

  // A tree that unmounts must not leave a stale opener behind; a click would
  // land on a page that no longer exists.
  unregister();
  expect(requestSettings()).toBe(false);
  expect(opened).toEqual([null, "data"]);
});
