import { beforeEach, expect, test } from "bun:test";
import { appBackStack } from "@/m1/backStack";
import { installNativeBack } from "./nativeBack";

/** The singleton is shared by the app; no test starts with another's layers. */
beforeEach(() => {
  while (appBackStack.back()) {
    // Close every surface a previous test left open.
  }
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test("a shell that does not own Back installs nothing", () => {
  let listened = 0;
  const cleanup = installNativeBack({
    active: () => false,
    listen: async () => {
      listened += 1;
      return { unregister: async () => {} };
    },
    exit: () => {}
  });
  cleanup();

  expect(listened).toBe(0);
});

test("an active shell registers one listener", async () => {
  let listened = 0;
  let handler: (() => void) | null = null;
  const cleanup = installNativeBack({
    active: () => true,
    listen: async (next) => {
      listened += 1;
      handler = next;
      return { unregister: async () => {} };
    },
    exit: () => {}
  });
  await Promise.resolve();

  expect(listened).toBe(1);
  expect(handler).not.toBeNull();
  cleanup();
});

test("the first Back closes the top surface and does not exit", async () => {
  const registration = deferred<{ unregister(): Promise<void> }>();
  const state: { handler: (() => void) | null } = { handler: null };
  let exits = 0;
  const cleanup = installNativeBack({
    active: () => true,
    listen: (next) => {
      state.handler = next;
      return registration.promise;
    },
    exit: () => {
      exits += 1;
    }
  });
  registration.resolve({ unregister: async () => {} });
  await Promise.resolve();

  const closed: string[] = [];
  appBackStack.push(() => closed.push("surface"));
  state.handler?.();

  expect(closed).toEqual(["surface"]);
  expect(exits).toBe(0);
  cleanup();
});

test("Back with nothing open exits once", async () => {
  const registration = deferred<{ unregister(): Promise<void> }>();
  const state: { handler: (() => void) | null } = { handler: null };
  let exits = 0;
  const cleanup = installNativeBack({
    active: () => true,
    listen: (next) => {
      state.handler = next;
      return registration.promise;
    },
    exit: () => {
      exits += 1;
    }
  });
  registration.resolve({ unregister: async () => {} });
  await Promise.resolve();

  expect(appBackStack.size()).toBe(0);
  state.handler?.();
  await Promise.resolve();

  expect(exits).toBe(1);
  cleanup();
});

test("cleanup unregisters the native listener", async () => {
  const registration = deferred<{ unregister(): Promise<void> }>();
  let unregistered = 0;
  const cleanup = installNativeBack({
    active: () => true,
    listen: () => registration.promise,
    exit: () => {}
  });
  registration.resolve({
    unregister: async () => {
      unregistered += 1;
    }
  });
  await Promise.resolve();

  cleanup();
  await Promise.resolve();

  expect(unregistered).toBe(1);
});

test("a listener that arrives after cleanup is unregistered immediately", async () => {
  const registration = deferred<{ unregister(): Promise<void> }>();
  let unregistered = 0;
  const cleanup = installNativeBack({
    active: () => true,
    listen: () => registration.promise,
    exit: () => {}
  });

  cleanup();
  registration.resolve({
    unregister: async () => {
      unregistered += 1;
    }
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(unregistered).toBe(1);
});
