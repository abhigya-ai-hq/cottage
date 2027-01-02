import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  FeedbackInput,
  FeedbackKind,
  FeedbackPlatform,
  FeedbackPort,
  FeedbackSubmitResult
} from "@/ports/feedback";
import { FeedbackSheet, type FeedbackSheetProps } from "./FeedbackSheet";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function fakePort(
  respond: (input: FeedbackInput) => Promise<FeedbackSubmitResult> = async () => ({ kind: "ok" })
): { readonly port: FeedbackPort; readonly inputs: FeedbackInput[] } {
  const inputs: FeedbackInput[] = [];
  return {
    inputs,
    port: {
      submit: (input) => {
        inputs.push(input);
        return respond(input);
      }
    }
  };
}

const BASE_PROPS = {
  open: true,
  platform: "web" as FeedbackPlatform,
  appVersion: "0.1.0"
};

function renderSheet(overrides: Partial<FeedbackSheetProps> = {}): {
  readonly root: ReactTestRenderer;
  readonly calls: string[];
  readonly update: (next?: Partial<FeedbackSheetProps>) => void;
} {
  const calls: string[] = [];
  const port = overrides.port ?? fakePort().port;
  let root!: ReactTestRenderer;

  const element = (next: Partial<FeedbackSheetProps> = {}) => (
    <FeedbackSheet
      {...BASE_PROPS}
      onOpenChange={(open) => calls.push(`open:${open}`)}
      port={port}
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

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function allText(root: ReactTestRenderer): string {
  return textContent(root.root);
}

function byTestId(root: ReactTestRenderer, testId: string): ReactTestInstance {
  return root.root.findByProps({ "data-testid": testId });
}

function maybeByTestId(root: ReactTestRenderer, testId: string): ReactTestInstance | undefined {
  return root.root.findAllByProps({ "data-testid": testId })[0];
}

function labelTexts(root: ReactTestRenderer): string[] {
  return root.root.findAllByType("label").map((node) => textContent(node).trim());
}

async function chooseKind(root: ReactTestRenderer, kind: FeedbackKind): Promise<void> {
  await act(async () => {
    byTestId(root, `m1-feedback-kind-${kind}`).props.onClick();
  });
}

async function typeTitle(root: ReactTestRenderer, value: string): Promise<void> {
  await act(async () => {
    byTestId(root, "m1-feedback-title").props.onChange({ target: { value } });
  });
}

async function typeDetails(root: ReactTestRenderer, value: string): Promise<void> {
  await act(async () => {
    byTestId(root, "m1-feedback-details").props.onChange({ target: { value } });
  });
}

async function submit(root: ReactTestRenderer): Promise<void> {
  const form = root.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
}

test("opens with the feature kind, three choices, and the feature labels", () => {
  const { root } = renderSheet();
  const text = allText(root);
  expect(text).toContain("Send feedback");
  expect(byTestId(root, "m1-feedback-kind-bug").props["aria-checked"]).toBe(false);
  expect(byTestId(root, "m1-feedback-kind-feature").props["aria-checked"]).toBe(true);
  expect(byTestId(root, "m1-feedback-kind-connector").props["aria-checked"]).toBe(false);
  expect(
    ["bug", "feature", "connector"].map((kind) =>
      textContent(byTestId(root, `m1-feedback-kind-${kind}`)).trim()
    )
  ).toEqual(["Bug", "Feature request", "New app"]);
  expect(labelTexts(root)).toEqual(expect.arrayContaining(["Summary", "What do you want?"]));
  root.unmount();
});

test("initialKind connector selects New app and uses connector labels", () => {
  const { root } = renderSheet({ initialKind: "connector" });
  expect(byTestId(root, "m1-feedback-kind-connector").props["aria-checked"]).toBe(true);
  expect(byTestId(root, "m1-feedback-kind-feature").props["aria-checked"]).toBe(false);
  const labels = labelTexts(root);
  expect(labels).toContain("App or service");
  expect(labels).toContain("What should Cottage do with it?");
  expect(allText(root)).toContain(
    "Feedback is stored on Cottage's servers. Don't include passwords, keys, or private data."
  );
  root.unmount();
});

test("bug kind uses Summary and What happened?", async () => {
  const { root } = renderSheet();
  await chooseKind(root, "bug");
  expect(byTestId(root, "m1-feedback-kind-bug").props["aria-checked"]).toBe(true);
  expect(labelTexts(root)).toEqual(expect.arrayContaining(["Summary", "What happened?"]));
  root.unmount();
});

test("empty submit does not call the port and clears errors after fixing", async () => {
  const { root, inputs } = (() => {
    const fake = fakePort();
    return { ...renderSheet({ port: fake.port }), inputs: fake.inputs };
  })();
  await submit(root);
  expect(inputs).toHaveLength(0);
  expect(allText(root)).toContain("Add a summary.");
  expect(allText(root)).toContain("Add details.");

  await typeTitle(root, "Add calendar sync");
  await typeDetails(root, "Sync events to my calendar.");
  expect(allText(root)).not.toContain("Add a summary.");
  expect(allText(root)).not.toContain("Add details.");
  root.unmount();
});

test("empty connector submit asks for the app or service", async () => {
  const { root } = renderSheet({ initialKind: "connector" });
  await submit(root);
  expect(allText(root)).toContain("Add an app or service.");
  expect(allText(root)).toContain("Add details.");
  root.unmount();
});

test("over-limit title and details are rejected locally with the limit named", async () => {
  const fake = fakePort();
  const { root } = renderSheet({ port: fake.port });
  await typeTitle(root, "a".repeat(121));
  await typeDetails(root, "d".repeat(4001));
  await submit(root);
  expect(fake.inputs).toHaveLength(0);
  const text = allText(root);
  expect(text).toContain("120");
  expect(text).toContain("4000");
  root.unmount();
});

test("exactly 120 and 4000 emoji code points are accepted", async () => {
  const fake = fakePort();
  const { root } = renderSheet({ port: fake.port });
  const title = "😀".repeat(120);
  const details = "😀".repeat(4000);
  await typeTitle(root, title);
  await typeDetails(root, details);
  await submit(root);
  expect(fake.inputs).toHaveLength(1);
  expect(fake.inputs[0]).toEqual({
    kind: "feature",
    title,
    details,
    platform: "web",
    appVersion: "0.1.0"
  });
  expect(byTestId(root, "m1-feedback-success")).toBeDefined();
  root.unmount();
});

test("valid submit trims the draft, sends once, and disables the button while pending", async () => {
  const pending = deferred<FeedbackSubmitResult>();
  const fake = fakePort(() => pending.promise);
  const { root } = renderSheet({ port: fake.port, platform: "desktop", appVersion: "0.9.1" });
  await chooseKind(root, "bug");
  await typeTitle(root, "  Sign-in fails  ");
  await typeDetails(root, "  After update  ");
  await submit(root);

  expect(fake.inputs).toEqual([
    {
      kind: "bug",
      title: "Sign-in fails",
      details: "After update",
      platform: "desktop",
      appVersion: "0.9.1"
    }
  ]);
  expect(byTestId(root, "m1-feedback-submit").props.disabled).toBe(true);

  await submit(root);
  expect(fake.inputs).toHaveLength(1);

  await act(async () => {
    pending.resolve({ kind: "ok" });
    await pending.promise;
  });
  expect(byTestId(root, "m1-feedback-success").props.role).toBe("status");
  expect(allText(root)).toContain("Thanks. Your feedback was sent to the Cottage team.");
  root.unmount();
});

test("each failure result shows its fixed alert sentence", async () => {
  const cases: ReadonlyArray<readonly [Exclude<FeedbackSubmitResult["kind"], "ok">, string]> = [
    ["unauthenticated", "Sign in again to send feedback."],
    ["invalid", "Check the fields and try again."],
    ["rate_limited", "You've sent several requests in the last hour. Try again later."],
    ["unavailable", "Feedback isn't available right now."],
    ["network", "Couldn't send. Check your connection and try again."],
    ["unknown", "Couldn't send. Try again."]
  ];
  for (const [kind, copy] of cases) {
    const fake = fakePort(async () => ({ kind }));
    const { root } = renderSheet({ port: fake.port });
    await typeTitle(root, "Summary");
    await typeDetails(root, "Details");
    await submit(root);
    const alert = byTestId(root, "m1-feedback-error");
    expect(alert.props.role).toBe("alert");
    expect(textContent(alert)).toBe(copy);
    expect(maybeByTestId(root, "m1-feedback-success")).toBeUndefined();
    root.unmount();
  }
});

test("closing while pending drops the reply and reopening resets the form", async () => {
  const pending = deferred<FeedbackSubmitResult>();
  const fake = fakePort(() => pending.promise);
  const { root, update } = renderSheet({ port: fake.port });
  await typeTitle(root, "Old summary");
  await typeDetails(root, "Old details");
  await submit(root);
  expect(fake.inputs).toHaveLength(1);

  update({ open: false });
  update({ open: true });

  await act(async () => {
    pending.resolve({ kind: "ok" });
    await pending.promise;
  });
  expect(maybeByTestId(root, "m1-feedback-success")).toBeUndefined();
  expect(byTestId(root, "m1-feedback-title").props.value).toBe("");
  expect(byTestId(root, "m1-feedback-details").props.value).toBe("");
  expect(allText(root)).not.toContain("Thanks.");
  root.unmount();
});

test("reopening with a different initialKind selects that kind", async () => {
  const fake = fakePort();
  const { root, update } = renderSheet({ port: fake.port });
  await chooseKind(root, "connector");
  update({ open: false });
  update({ open: true, initialKind: "bug" });
  expect(byTestId(root, "m1-feedback-kind-bug").props["aria-checked"]).toBe(true);
  expect(labelTexts(root)).toContain("What happened?");
  root.unmount();
});

test("Done closes the sheet", async () => {
  const fake = fakePort();
  const { root, calls } = renderSheet({ port: fake.port });
  await typeTitle(root, "Add calendar sync");
  await typeDetails(root, "Sync events to my calendar.");
  await submit(root);
  await act(async () => {
    byTestId(root, "m1-feedback-done").props.onClick();
  });
  expect(calls).toContain("open:false");
  root.unmount();
});
