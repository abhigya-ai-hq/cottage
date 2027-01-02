import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { MemoryRepository } from "../evoluMemory";
import type { MemoryEnabledStorage } from "../memory/memoryEnabled";
import { MEMORY_ENABLED_STORAGE_KEY } from "../memory/memoryEnabled";
import { MEMORY_TEXT_MAX, type MemoryRecord } from "../memory/types";
import { M1MemorySection, type M1MemorySectionProps } from "./M1MemorySection";

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function memory(id: string, text: string, createdAt = "2026-12-01T10:00:00.000Z"): MemoryRecord {
  return {
    id,
    text,
    createdAt,
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
}

interface FakeStorage extends MemoryEnabledStorage {
  readonly values: Map<string, string>;
  failWrites: boolean;
}

function fakeStorage(enabled: boolean | null = null): FakeStorage {
  const values = new Map<string, string>();
  if (enabled !== null) {
    values.set(MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled }));
  }
  const storage: FakeStorage = {
    values,
    failWrites: false,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (storage.failWrites) throw new Error("blocked");
      values.set(key, value);
    }
  };
  return storage;
}

interface FakeRepository {
  readonly repository: MemoryRepository;
  readonly calls: {
    loads: number;
    replaces: string[];
    clears: number;
  };
  set(memories: readonly MemoryRecord[]): void;
  failReplace: boolean;
  failClear: boolean;
}

function fakeRepository(
  initial: readonly MemoryRecord[] = [],
  options: { readonly loadError?: boolean; readonly loadGate?: Promise<void> } = {}
): FakeRepository {
  let snapshot = [...initial];
  let ids = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const calls: FakeRepository["calls"] = {
    loads: 0,
    replaces: [],
    clears: 0
  };
  const state: FakeRepository = {
    repository: {
      async load() {
        calls.loads += 1;
        if (options.loadGate) await options.loadGate;
        if (options.loadError) throw new Error("refused");
        return snapshot;
      },
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async create(text) {
        const id = `created-${(ids += 1)}`;
        snapshot = [memory(id, text, "2026-12-02T10:00:00.000Z"), ...snapshot];
        emit();
        return id;
      },
      async update() {},
      async remove() {},
      async clear() {
        calls.clears += 1;
        if (state.failClear) throw new Error("refused");
        snapshot = [];
        emit();
      },
      async replaceProfile(text) {
        calls.replaces.push(text);
        if (state.failReplace) throw new Error("refused");
        const primary = snapshot[0];
        if (primary === undefined) {
          const id = `created-${(ids += 1)}`;
          snapshot = [memory(id, text, "2026-12-02T10:00:00.000Z")];
        } else {
          snapshot = [{ ...primary, text }];
        }
        emit();
      },
      async markUsed() {},
      dispose() {
        listeners.clear();
      }
    },
    calls,
    set(memories) {
      snapshot = [...memories];
      emit();
    },
    failReplace: false,
    failClear: false
  };
  return state;
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function host(root: ReactTestRenderer, testId: string): ReactTestInstance {
  return root.root.find(
    (node) => typeof node.type === "string" && node.props["data-testid"] === testId
  );
}

function hosts(root: ReactTestRenderer, testId: string): ReactTestInstance[] {
  return root.root.findAll(
    (node) => typeof node.type === "string" && node.props["data-testid"] === testId
  );
}

function toggleGroup(root: ReactTestRenderer): ReactTestInstance {
  return host(root, "m1-settings-memory-toggle");
}

function toggleOption(root: ReactTestRenderer, label: "On" | "Off"): ReactTestInstance {
  const option = toggleGroup(root)
    .findAll((node) => node.type === "button")
    .find((node) => textContent(node) === label);
  if (option === undefined) throw new Error(`missing ${label} memory toggle option`);
  return option;
}

async function renderSection(
  overrides: Partial<M1MemorySectionProps> = {},
  repo: MemoryRepository | null = fakeRepository().repository
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1MemorySection repository={repo} {...overrides} />);
  });
  await act(async () => {
    await settle();
  });
  return root;
}

function change(input: ReactTestInstance, value: string): void {
  input.props.onChange({ target: { value } });
}

async function submit(form: ReactTestInstance): Promise<void> {
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await settle();
  });
}

async function openEditor(root: ReactTestRenderer): Promise<void> {
  await act(async () => {
    host(root, "m1-settings-memory-edit").props.onClick();
  });
}

async function editParagraph(root: ReactTestRenderer, value: string): Promise<void> {
  await openEditor(root);
  act(() => change(host(root, "m1-settings-memory-edit-input"), value));
  await submit(host(root, "m1-settings-memory-edit-form"));
}

describe("the local memory switch", () => {
  test("defaults on, reads injected storage, and writes false then true", async () => {
    const storage = fakeStorage();
    const root = await renderSection(
      { storage, root: new EventTarget() },
      fakeRepository().repository
    );

    expect(toggleGroup(root).props.role).toBe("radiogroup");
    expect(toggleGroup(root).props["aria-labelledby"]).toBe("m1-settings-memory-toggle-label");
    expect(toggleGroup(root).props["aria-describedby"]).toBe("m1-settings-memory-toggle-hint");
    expect(JSON.stringify(root.toJSON())).not.toContain("Deleting a memory");
    expect(toggleOption(root, "On").props["aria-checked"]).toBe(true);
    expect(toggleOption(root, "Off").props["aria-checked"]).toBe(false);

    await act(async () => {
      toggleOption(root, "Off").props.onClick();
    });
    expect(storage.values.get(MEMORY_ENABLED_STORAGE_KEY)).toBe(
      JSON.stringify({ schema: 1, enabled: false })
    );
    expect(toggleOption(root, "Off").props["aria-checked"]).toBe(true);
    expect(toggleOption(root, "On").props["aria-checked"]).toBe(false);

    await act(async () => {
      toggleOption(root, "On").props.onClick();
    });
    expect(storage.values.get(MEMORY_ENABLED_STORAGE_KEY)).toBe(
      JSON.stringify({ schema: 1, enabled: true })
    );
    expect(toggleOption(root, "On").props["aria-checked"]).toBe(true);

    root.unmount();
  });

  test("a failed write keeps the prior value and announces it inline", async () => {
    const storage = fakeStorage(true);
    storage.failWrites = true;
    const root = await renderSection(
      { storage, root: new EventTarget() },
      fakeRepository().repository
    );

    await act(async () => {
      toggleOption(root, "Off").props.onClick();
    });

    expect(toggleOption(root, "On").props["aria-checked"]).toBe(true);
    expect(storage.values.get(MEMORY_ENABLED_STORAGE_KEY)).toBe(
      JSON.stringify({ schema: 1, enabled: true })
    );
    const status = root.root.find(
      (node) => node.type === "p" && node.props.id === "m1-settings-memory-toggle-status"
    );
    expect(status.props["aria-live"]).toBe("polite");
    expect(textContent(status)).toBe("Couldn't save this setting on this device.");

    root.unmount();
  });

  test("a notification on the injected root updates the toggle", async () => {
    const storage = fakeStorage(true);
    const target = new EventTarget();
    const root = await renderSection({ storage, root: target }, fakeRepository().repository);
    expect(toggleOption(root, "On").props["aria-checked"]).toBe(true);

    act(() => {
      storage.values.set(MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled: false }));
      target.dispatchEvent(new Event("cottage:memory-enabled"));
    });

    expect(toggleOption(root, "On").props["aria-checked"]).toBe(false);
    expect(toggleOption(root, "Off").props["aria-checked"]).toBe(true);
    root.unmount();
  });
});

describe("the memory paragraph", () => {
  test("shows one natural profile paragraph and follows repository snapshots", async () => {
    const prose = "You prefer concise, decision-first replies and live in Lisbon.";
    const repo = fakeRepository([memory("mem-1", prose)]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    expect(repo.calls.loads).toBe(1);
    const paragraph = host(root, "m1-settings-memory-paragraph");
    expect(paragraph.type).toBe("p");
    expect(textContent(paragraph)).toBe(prose);
    expect(root.root.findAll((node) => node.type === "ul" || node.type === "li")).toHaveLength(0);
    expect(hosts(root, "m1-settings-memory-list")).toHaveLength(0);
    expect(hosts(root, "m1-settings-memory-add-form")).toHaveLength(0);

    act(() => {
      repo.set([memory("mem-1", "You live in Porto and build a dinghy.")]);
    });
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(
      "You live in Porto and build a dinghy."
    );

    root.unmount();
  });

  test("joins legacy multiple rows into one visual paragraph with spaces", async () => {
    const repo = fakeRepository([
      memory("mem-1", "You drink tea after lunch"),
      memory("mem-2", "You work in Lisbon")
    ]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    const paragraph = host(root, "m1-settings-memory-paragraph");
    expect(textContent(paragraph)).toBe("You drink tea after lunch You work in Lisbon");
    expect(textContent(paragraph)).not.toContain("\n");
    expect(textContent(paragraph)).not.toContain("- ");
    root.unmount();
  });

  test("shows loading, error, empty, and unavailable states in plain sentences", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loadingRepo = fakeRepository([], { loadGate: gate });
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <M1MemorySection
          repository={loadingRepo.repository}
          storage={fakeStorage(true)}
          root={new EventTarget()}
        />
      );
    });
    expect(textContent(host(root, "m1-settings-memory-loading"))).toBe("Loading memories…");
    expect(hosts(root, "m1-settings-memory-edit")).toHaveLength(0);
    await act(async () => {
      release();
      await settle();
    });
    expect(textContent(host(root, "m1-settings-memory-empty"))).toBe("No memories yet.");
    root.unmount();

    const failing = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      fakeRepository([], { loadError: true }).repository
    );
    expect(textContent(host(failing, "m1-settings-memory-error"))).toBe(
      "The local memory database could not be opened."
    );
    expect(hosts(failing, "m1-settings-memory-edit")).toHaveLength(0);
    failing.unmount();

    const unavailable = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      null
    );
    expect(textContent(host(unavailable, "m1-settings-memory-unavailable"))).toBe(
      "Memories aren't available in this version."
    );
    expect(hosts(unavailable, "m1-settings-memory-edit")).toHaveLength(0);
    expect(toggleOption(unavailable, "On").props["aria-checked"]).toBe(true);
    unavailable.unmount();
  });

  test("off keeps the paragraph visible and its edit control usable", async () => {
    const repo = fakeRepository([memory("mem-1", "You work in Lisbon.")]);
    const root = await renderSection(
      { storage: fakeStorage(false), root: new EventTarget() },
      repo.repository
    );

    expect(toggleOption(root, "Off").props["aria-checked"]).toBe(true);
    expect(
      textContent(root.root.find((node) => node.props.id === "m1-settings-memory-toggle-hint"))
    ).toBe("Existing memories stay until you delete them, and none are used while this is off.");
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe("You work in Lisbon.");
    expect(host(root, "m1-settings-memory-edit").props.disabled).toBe(false);

    await openEditor(root);
    expect(host(root, "m1-settings-memory-edit-input").props.value).toBe("You work in Lisbon.");
    act(() => change(host(root, "m1-settings-memory-edit-input"), "You work in Porto."));
    await submit(host(root, "m1-settings-memory-edit-form"));
    expect(repo.calls.replaces).toEqual(["You work in Porto."]);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe("You work in Porto.");
    root.unmount();
  });
});

describe("editing the memory paragraph", () => {
  test("prefills the paragraph, cancels without writing, and unchanged save writes nothing", async () => {
    const prose = "You drink tea after lunch and work in Lisbon.";
    const repo = fakeRepository([memory("mem-1", prose)]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    await openEditor(root);
    const input = host(root, "m1-settings-memory-edit-input");
    expect(input.props.value).toBe(prose);
    expect(hosts(root, "m1-settings-memory-paragraph")).toHaveLength(0);

    await act(async () => {
      host(root, "m1-settings-memory-edit-cancel").props.onClick();
    });
    expect(hosts(root, "m1-settings-memory-edit-input")).toHaveLength(0);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(prose);
    expect(repo.calls.replaces).toEqual([]);

    await openEditor(root);
    await submit(host(root, "m1-settings-memory-edit-form"));
    expect(repo.calls.replaces).toEqual([]);
    expect(hosts(root, "m1-settings-memory-edit-input")).toHaveLength(0);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(prose);
    root.unmount();
  });

  test("saves an edited paragraph as one normalized row", async () => {
    const repo = fakeRepository([memory("mem-1", "You drink tea after lunch.")]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    await editParagraph(root, "  You live in Lisbon.\n\nYou build a dinghy over winter.  ");

    expect(repo.calls.replaces).toEqual(["You live in Lisbon. You build a dinghy over winter."]);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(
      "You live in Lisbon. You build a dinghy over winter."
    );
    root.unmount();
  });

  test("editing legacy multiple rows consolidates them into one profile row", async () => {
    const repo = fakeRepository([
      memory("mem-1", "You drink tea after lunch"),
      memory("mem-2", "You work in Lisbon"),
      memory("mem-3", "You build a dinghy")
    ]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(
      "You drink tea after lunch You work in Lisbon You build a dinghy"
    );

    await editParagraph(
      root,
      "You drink tea after lunch, work in Lisbon, and build a dinghy over winter."
    );

    expect(repo.calls.replaces).toEqual([
      "You drink tea after lunch, work in Lisbon, and build a dinghy over winter."
    ]);
    expect(repo.repository.getSnapshot()).toHaveLength(1);
    expect(repo.repository.getSnapshot()[0]?.id).toBe("mem-1");
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(
      "You drink tea after lunch, work in Lisbon, and build a dinghy over winter."
    );
    root.unmount();
  });

  test("editing legacy rows with the same joined text still consolidates", async () => {
    const repo = fakeRepository([
      memory("mem-1", "You drink tea"),
      memory("mem-2", "You work in Lisbon")
    ]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    await editParagraph(root, "You drink tea You work in Lisbon");

    expect(repo.calls.replaces).toEqual(["You drink tea You work in Lisbon"]);
    expect(repo.repository.getSnapshot()).toHaveLength(1);
    root.unmount();
  });

  test("rejects blank and over-cap edits inline without writing or echoing text", async () => {
    const repo = fakeRepository([memory("mem-1", "You drink tea.")]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    await editParagraph(root, "   \n  ");
    expect(repo.calls.replaces).toEqual([]);
    expect(textContent(root.root.findByProps({ role: "alert" }))).toBe(
      "Enter at least one memory. To remove everything, use Clear all."
    );
    expect(hosts(root, "m1-settings-memory-edit-input")).toHaveLength(1);

    const overCap = `Secret ${"x".repeat(MEMORY_TEXT_MAX)}`;
    act(() => change(host(root, "m1-settings-memory-edit-input"), overCap));
    await submit(host(root, "m1-settings-memory-edit-form"));
    expect(repo.calls.replaces).toEqual([]);
    const alert = textContent(root.root.findByProps({ role: "alert" }));
    expect(alert).toBe(`Keep the memory paragraph to ${MEMORY_TEXT_MAX} characters.`);
    expect(alert).not.toContain("Secret");
    expect(hosts(root, "m1-settings-memory-edit-input")).toHaveLength(1);
    root.unmount();
  });

  test("a failed save uses a generic message, closes the editor, and shows the snapshot", async () => {
    const repo = fakeRepository([memory("mem-1", "You have a cat named Soup.")]);
    repo.failReplace = true;
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    await editParagraph(root, "You changed the cat's name.");

    const error = host(root, "m1-settings-memory-action-error");
    expect(error.props["aria-live"]).toBe("polite");
    expect(textContent(error)).toBe("Couldn't save your memories. Try again.");
    expect(textContent(error)).not.toContain("cat");
    expect(hosts(root, "m1-settings-memory-edit-input")).toHaveLength(0);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe(
      "You have a cat named Soup."
    );
    root.unmount();
  });

  test("empty state adds a profile through the same paragraph editor", async () => {
    const repo = fakeRepository();
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    expect(textContent(host(root, "m1-settings-memory-empty"))).toBe("No memories yet.");
    await openEditor(root);
    expect(host(root, "m1-settings-memory-edit-input").props.value).toBe("");

    await submit(host(root, "m1-settings-memory-edit-form"));
    expect(repo.calls.replaces).toEqual([]);
    expect(textContent(root.root.findByProps({ role: "alert" }))).toBe("Enter a memory first.");

    act(() => change(host(root, "m1-settings-memory-edit-input"), "  You love   hiking  "));
    await submit(host(root, "m1-settings-memory-edit-form"));
    expect(repo.calls.replaces).toEqual(["You love hiking"]);
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toBe("You love hiking");
    root.unmount();
  });
});

describe("clearing all memories", () => {
  test("requires a second confirmation and can be cancelled", async () => {
    const repo = fakeRepository([
      memory("mem-1", "You drink tea"),
      memory("mem-2", "You work in Lisbon")
    ]);
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    expect(hosts(root, "m1-settings-memory-clear-confirm")).toHaveLength(0);
    act(() => {
      host(root, "m1-settings-memory-clear").props.onClick();
    });
    expect(host(root, "m1-settings-memory-clear-confirm")).toBeDefined();
    expect(host(root, "m1-settings-memory-clear-cancel")).toBeDefined();

    act(() => {
      host(root, "m1-settings-memory-clear-cancel").props.onClick();
    });
    expect(repo.calls.clears).toBe(0);
    expect(host(root, "m1-settings-memory-clear")).toBeDefined();

    act(() => {
      host(root, "m1-settings-memory-clear").props.onClick();
    });
    await act(async () => {
      host(root, "m1-settings-memory-clear-confirm").props.onClick();
      await settle();
    });
    expect(repo.calls.clears).toBe(1);
    expect(textContent(host(root, "m1-settings-memory-empty"))).toBe("No memories yet.");
    root.unmount();
  });

  test("a refused clear says so without echoing memory text", async () => {
    const repo = fakeRepository([memory("mem-1", "You drink tea.")]);
    repo.failClear = true;
    const root = await renderSection(
      { storage: fakeStorage(true), root: new EventTarget() },
      repo.repository
    );

    act(() => {
      host(root, "m1-settings-memory-clear").props.onClick();
    });
    await act(async () => {
      host(root, "m1-settings-memory-clear-confirm").props.onClick();
      await settle();
    });
    const error = host(root, "m1-settings-memory-action-error");
    expect(textContent(error)).toBe("Couldn't clear memories. Try again.");
    expect(textContent(error)).not.toContain("Drinks tea");
    expect(textContent(host(root, "m1-settings-memory-paragraph"))).toContain("You drink tea.");
    root.unmount();
  });
});
