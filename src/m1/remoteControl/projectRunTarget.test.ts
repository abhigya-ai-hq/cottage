import { describe, expect, test } from "bun:test";
import { readRemoteTargets, setRemoteTarget } from "../remote/remoteTarget";
import { INVALID_EXECUTION_TARGET_REASON } from "./deviceModel";
import {
  CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON,
  M1_PROJECT_RUN_TARGET_MIGRATED_KEY,
  M1_PROJECT_RUN_TARGET_STORAGE_KEY,
  clearProjectRunTarget,
  effectiveRunTarget,
  encodeLocalSshTarget,
  getProjectRunTarget,
  migrateLegacyProjectRunTargets,
  projectRunTargetOf,
  readPendingLegacyProjectTargets,
  readProjectRunTargets,
  remoteTargetOf,
  resolveProjectRunTarget,
  setProjectRunTarget,
  type ProjectRunTargetStorage
} from "./projectRunTarget";

const LOCAL = "device-local";
const HOST = "device-studio";

class MemoryStorage implements ProjectRunTargetStorage {
  readonly values = new Map<string, string>();
  readonly failKeys = new Set<string>();
  failWrite = false;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrite || this.failKeys.has(key)) throw new Error("storage write failed");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function rawDocument(storage: MemoryStorage): unknown {
  const raw = storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("canonical project run-target storage", () => {
  test("empty, local, linked host, and local SSH targets round-trip", () => {
    const storage = new MemoryStorage();
    expect(readProjectRunTargets(storage)).toEqual({ ok: true, targets: {} });
    expect(getProjectRunTarget(storage, "pilot")).toBeNull();

    expect(setProjectRunTarget(storage, "local-project", { deviceId: null, path: null })).toBe(
      true
    );
    expect(setProjectRunTarget(storage, "host-project", { deviceId: HOST, path: null })).toBe(true);
    const sshId = encodeLocalSshTarget(LOCAL, "studio");
    expect(sshId).toBe(`ssh:${LOCAL}:studio`);
    expect(
      setProjectRunTarget(storage, "ssh-project", {
        deviceId: sshId!,
        path: "/home/reader/pilot"
      })
    ).toBe(true);

    expect(getProjectRunTarget(storage, "local-project")).toEqual({
      kind: "target",
      deviceId: null,
      path: null
    });
    expect(getProjectRunTarget(storage, "host-project")).toEqual({
      kind: "target",
      deviceId: HOST,
      path: null
    });
    expect(getProjectRunTarget(storage, "ssh-project")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    });
    expect(rawDocument(storage)).toMatchObject({ version: 1 });
  });

  test("invalid writes are refused and existing targets stay intact", () => {
    const storage = new MemoryStorage();
    expect(setProjectRunTarget(storage, " ", { deviceId: HOST, path: null })).toBe(false);
    expect(
      setProjectRunTarget(storage, "pilot", { deviceId: `ssh:${LOCAL}:studio`, path: "relative" })
    ).toBe(false);
    expect(setProjectRunTarget(storage, "pilot", { deviceId: HOST, path: "/tmp" })).toBe(false);
    expect(
      setProjectRunTarget(storage, "pilot", { deviceId: "ssh:missing-alias", path: "/tmp" })
    ).toBe(false);
    expect(encodeLocalSshTarget("", "studio")).toBeNull();
    expect(encodeLocalSshTarget(LOCAL, "bad:alias")).toBeNull();
    expect(rawDocument(storage)).toBeNull();
  });

  test("clear forgets one project's target and only writes when one exists", () => {
    const storage = new MemoryStorage();
    expect(clearProjectRunTarget(storage, "pilot")).toBe(false);
    setProjectRunTarget(storage, "pilot", { deviceId: HOST, path: null });
    setProjectRunTarget(storage, "other", { deviceId: null, path: null });

    expect(clearProjectRunTarget(storage, "pilot")).toBe(true);
    expect(getProjectRunTarget(storage, "pilot")).toBeNull();
    expect(getProjectRunTarget(storage, "other")).toEqual({
      kind: "target",
      deviceId: null,
      path: null
    });
    expect(clearProjectRunTarget(storage, "pilot")).toBe(false);
  });

  test("an invalid entry fails closed while its sibling still resolves", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      M1_PROJECT_RUN_TARGET_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        targets: {
          pilot: { deviceId: `ssh:${LOCAL}:studio`, path: "relative" },
          other: { deviceId: HOST, path: null }
        }
      })
    );
    const read = readProjectRunTargets(storage);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.targets.pilot).toMatchObject({
      kind: "invalid",
      reason: INVALID_EXECUTION_TARGET_REASON
    });
    const resolved = resolveProjectRunTarget(read.targets.pilot!, LOCAL);
    expect(resolved).toMatchObject({
      kind: "resolved",
      target: { kind: "invalid", reason: INVALID_EXECUTION_TARGET_REASON }
    });
    expect(remoteTargetOf(resolved)).toBeNull();
    expect(read.targets.other).toEqual({ kind: "target", deviceId: HOST, path: null });
  });

  test("a corrupt whole document reads as corrupt and fails closed for every project", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, "{not json");
    const read = readProjectRunTargets(storage);
    expect(read).toMatchObject({
      ok: false,
      reason: CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON
    });
    const stored = projectRunTargetOf(read, "pilot");
    expect(stored).toMatchObject({ kind: "invalid" });
    const resolved = resolveProjectRunTarget(stored, LOCAL);
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.target.kind).toBe("invalid");
    }

    // A wrong version is corrupt too, never silently read as an empty doc.
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, JSON.stringify({ version: 2, targets: {} }));
    expect(readProjectRunTargets(storage).ok).toBe(false);

    // An explicit save recovers a corrupt document with the new choice only.
    const before = storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY);
    expect(setProjectRunTarget(storage, "pilot", { deviceId: HOST, path: null })).toBe(true);
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY)).not.toBe(before);
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: HOST,
      path: null
    });

    // An explicit clear is the other recovery path for a corrupt document.
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, "{not json");
    expect(clearProjectRunTarget(storage, "pilot")).toBe(true);
    expect(readProjectRunTargets(storage)).toEqual({ ok: true, targets: {} });
  });

  test("a refused storage write reports false without changing the saved target", () => {
    const storage = new MemoryStorage();
    expect(setProjectRunTarget(storage, "pilot", { deviceId: HOST, path: null })).toBe(true);
    const before = storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY);
    storage.failWrite = true;
    expect(setProjectRunTarget(storage, "pilot", { deviceId: null, path: null })).toBe(false);
    expect(clearProjectRunTarget(storage, "pilot")).toBe(false);
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY)).toBe(before);
  });
});

describe("project run-target resolution and precedence", () => {
  test("conversation override wins over the project default and local fallback", () => {
    const conversationOverride = { kind: "host", deviceId: HOST } as const;
    const projectDefault = {
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    } as const;

    const effective = effectiveRunTarget(conversationOverride, projectDefault, LOCAL);
    expect(effective).toEqual({
      kind: "resolved",
      target: conversationOverride,
      path: null
    });
    expect(remoteTargetOf(effective)).toBeNull();
  });

  test("without an override the project default applies, else this device", () => {
    const projectDefault = {
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    } as const;
    const ssh = effectiveRunTarget(null, projectDefault, LOCAL);
    expect(ssh).toMatchObject({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "studio" },
      path: "/home/reader/pilot"
    });
    expect(remoteTargetOf(ssh)).toEqual({ alias: "studio", path: "/home/reader/pilot" });

    expect(effectiveRunTarget(null, null, LOCAL)).toEqual({
      kind: "resolved",
      target: { kind: "local" },
      path: null
    });
  });

  test("a pending legacy alias stays remote while the desktop id is unknown", () => {
    const pending = effectiveRunTarget(null, null, "", {
      alias: "studio",
      path: "/home/reader/pilot"
    });
    expect(pending).toEqual({
      kind: "pending",
      sshAlias: "studio",
      path: "/home/reader/pilot"
    });
    expect(remoteTargetOf(pending)).toEqual({ alias: "studio", path: "/home/reader/pilot" });

    // Once known, the pending alias resolves to its canonical SSH target.
    const resolved = effectiveRunTarget(null, null, LOCAL, {
      alias: "studio",
      path: "/home/reader/pilot"
    });
    expect(resolved).toMatchObject({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "studio" },
      path: "/home/reader/pilot"
    });
    expect(remoteTargetOf(resolved)).toEqual({ alias: "studio", path: "/home/reader/pilot" });
  });

  test("an explicit local conversation choice beats a remote project default", () => {
    const projectDefault = {
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    } as const;
    const local = effectiveRunTarget({ kind: "local" }, projectDefault, LOCAL);
    expect(local).toEqual({
      kind: "resolved",
      target: { kind: "local" },
      path: null
    });
    expect(remoteTargetOf(local)).toBeNull();
  });

  test("a conversation SSH override keeps the project's matching remote folder", () => {
    const projectDefault = {
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    } as const;
    const override = {
      kind: "ssh",
      desktopDeviceId: LOCAL,
      sshAlias: "studio"
    } as const;
    const canonical = effectiveRunTarget(override, projectDefault, LOCAL);
    expect(canonical).toEqual({
      kind: "resolved",
      target: override,
      path: "/home/reader/pilot"
    });
    expect(remoteTargetOf(canonical)).toEqual({
      alias: "studio",
      path: "/home/reader/pilot"
    });

    // A pending legacy project default still supplies the matching path.
    const legacy = effectiveRunTarget(override, null, LOCAL, {
      alias: "studio",
      path: "/home/reader/pilot"
    });
    expect(remoteTargetOf(legacy)).toEqual({
      alias: "studio",
      path: "/home/reader/pilot"
    });

    // A different alias or a non-SSH default has no folder to borrow.
    const other = effectiveRunTarget(
      { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "build" },
      projectDefault,
      LOCAL
    );
    expect(other).toEqual({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "build" },
      path: null
    });
    expect(remoteTargetOf(other)).toEqual({ alias: "build", path: null });
    const hostDefault = effectiveRunTarget(
      override,
      { kind: "target", deviceId: HOST, path: null },
      LOCAL
    );
    expect(remoteTargetOf(hostDefault)).toEqual({ alias: "studio", path: null });
  });

  test("a corrupt project record resolves invalid and never local", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, "null");
    const stored = getProjectRunTarget(storage, "pilot");
    const resolved = effectiveRunTarget(null, stored, LOCAL);
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.target.kind).toBe("invalid");
      expect(resolved.target.kind === "invalid" ? resolved.target.reason : null).toBe(
        CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON
      );
    }
  });
});

describe("legacy remote target migration", () => {
  test("valid legacy entries migrate to canonical SSH targets with their folders", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    setRemoteTarget(storage, "notes", { alias: "build", path: "/srv/notes" });

    const result = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(result.status).toBe("migrated");
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    });
    expect(getProjectRunTarget(storage, "notes")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:build`,
      path: "/srv/notes"
    });
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).not.toBeNull();
    expect(readPendingLegacyProjectTargets(storage)).toEqual({});

    // A second run never re-applies the legacy document over a newer choice.
    expect(clearProjectRunTarget(storage, "pilot")).toBe(true);
    expect(migrateLegacyProjectRunTargets(storage, LOCAL).status).toBe("nothing");
    expect(getProjectRunTarget(storage, "pilot")).toBeNull();
  });

  test("an existing canonical choice wins over a legacy entry", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    setProjectRunTarget(storage, "pilot", { deviceId: HOST, path: null });

    const result = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(result.status).toBe("nothing");
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).not.toBeNull();
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: HOST,
      path: null
    });
  });

  test("migration defers until the desktop id is known and leaves legacy readable", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });

    const deferred = migrateLegacyProjectRunTargets(storage, "");
    expect(deferred.status).toBe("deferred");
    expect(getProjectRunTarget(storage, "pilot")).toBeNull();
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).toBeNull();
    expect(readRemoteTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });
    expect(readPendingLegacyProjectTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });
  });

  test("a failed write leaves the legacy document intact and migration retryable", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    storage.failWrite = true;

    const failed = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(failed.status).toBe("failed");
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).toBeNull();
    expect(readRemoteTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });
    expect(readPendingLegacyProjectTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });

    storage.failWrite = false;
    expect(migrateLegacyProjectRunTargets(storage, LOCAL).status).toBe("migrated");
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    });
  });

  test("a corrupt canonical document is not overwritten by migration", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, "{not json");

    const result = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(result.status).toBe("failed");
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY)).toBe("{not json");
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).toBeNull();
    expect(readRemoteTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });
  });

  test("a marker write failure after canonical migration does not resurrect a cleared legacy entry", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    storage.failKeys.add(M1_PROJECT_RUN_TARGET_MIGRATED_KEY);

    const failed = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(failed.status).toBe("failed");
    expect(failed.read).toMatchObject({ ok: true });
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    });
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).toBeNull();
    expect(readRemoteTargets(storage)).toEqual({});
    expect(readPendingLegacyProjectTargets(storage)).toEqual({});

    // A newer clear is not re-applied from legacy data even while the marker
    // is still absent; a retry only writes the marker.
    expect(clearProjectRunTarget(storage, "pilot")).toBe(true);
    storage.failKeys.clear();
    expect(migrateLegacyProjectRunTargets(storage, LOCAL).status).toBe("nothing");
    expect(getProjectRunTarget(storage, "pilot")).toBeNull();
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).not.toBeNull();
  });

  test("an unrepresentable legacy alias stays pending while valid siblings migrate", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    setRemoteTarget(storage, "broken", { alias: "bad:alias", path: "/srv/broken" });

    const result = migrateLegacyProjectRunTargets(storage, LOCAL);
    expect(result.status).toBe("deferred");
    expect(getProjectRunTarget(storage, "pilot")).toEqual({
      kind: "target",
      deviceId: `ssh:${LOCAL}:studio`,
      path: "/home/reader/pilot"
    });
    expect(getProjectRunTarget(storage, "broken")).toBeNull();
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).toBeNull();
    expect(readRemoteTargets(storage)).toEqual({
      broken: { alias: "bad:alias", path: "/srv/broken" }
    });
    expect(readPendingLegacyProjectTargets(storage)).toEqual({
      broken: { alias: "bad:alias", path: "/srv/broken" }
    });
    const pending = effectiveRunTarget(null, null, LOCAL, {
      alias: "bad:alias",
      path: "/srv/broken"
    });
    expect(pending).toMatchObject({
      kind: "resolved",
      target: { kind: "invalid", reason: INVALID_EXECUTION_TARGET_REASON }
    });
  });

  test("missing legacy data marks migration done without writing a target", () => {
    const storage = new MemoryStorage();
    expect(migrateLegacyProjectRunTargets(storage, LOCAL).status).toBe("nothing");
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY)).not.toBeNull();
  });
});

describe("project run-target canonicalization of collapsed devices", () => {
  const OLD_COPY = "device-old-copy";
  const LOCAL_COPY = "device-local-copy";
  const REP = "device-rep";
  const canonical = new Map([
    [OLD_COPY, REP],
    [LOCAL_COPY, LOCAL]
  ]);

  test("stored host and SSH defaults naming an old copy resolve to the representative", () => {
    const host = resolveProjectRunTarget(
      { kind: "target", deviceId: OLD_COPY, path: null },
      LOCAL,
      canonical
    );
    expect(host).toEqual({ kind: "resolved", target: { kind: "host", deviceId: REP }, path: null });

    const ssh = resolveProjectRunTarget(
      { kind: "target", deviceId: `ssh:${OLD_COPY}:build`, path: "/srv/app" },
      LOCAL,
      canonical
    );
    expect(ssh).toEqual({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: REP, sshAlias: "build" },
      path: "/srv/app"
    });
  });

  test("an old copy of this machine resolves local and drops a remote folder", () => {
    expect(
      resolveProjectRunTarget(
        { kind: "target", deviceId: LOCAL_COPY, path: null },
        LOCAL,
        canonical
      )
    ).toEqual({ kind: "resolved", target: { kind: "local" }, path: null });
    expect(
      resolveProjectRunTarget(
        { kind: "target", deviceId: `ssh:${LOCAL_COPY}:build`, path: "/srv/app" },
        LOCAL,
        canonical
      )
    ).toEqual({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "build" },
      path: "/srv/app"
    });
  });

  test("unmapped and invalid defaults never silently become local", () => {
    expect(
      resolveProjectRunTarget(
        { kind: "target", deviceId: "device-gone", path: null },
        LOCAL,
        canonical
      )
    ).toEqual({
      kind: "resolved",
      target: { kind: "host", deviceId: "device-gone" },
      path: null
    });
    const invalid = resolveProjectRunTarget(
      { kind: "target", deviceId: "ssh:missing-alias", path: null },
      LOCAL,
      canonical
    );
    expect(invalid).toMatchObject({
      kind: "resolved",
      target: { kind: "invalid", reason: INVALID_EXECUTION_TARGET_REASON }
    });
  });

  test("effectiveRunTarget canonicalizes a conversation override and matches project paths", () => {
    const projectDefault = {
      kind: "target",
      deviceId: `ssh:${OLD_COPY}:build`,
      path: "/srv/app"
    } as const;
    const override = {
      kind: "ssh",
      desktopDeviceId: OLD_COPY,
      sshAlias: "build"
    } as const;
    expect(effectiveRunTarget(override, projectDefault, LOCAL, null, canonical)).toEqual({
      kind: "resolved",
      target: { kind: "ssh", desktopDeviceId: REP, sshAlias: "build" },
      path: "/srv/app"
    });

    expect(
      effectiveRunTarget(
        { kind: "host", deviceId: OLD_COPY },
        projectDefault,
        LOCAL,
        null,
        canonical
      )
    ).toEqual({
      kind: "resolved",
      target: { kind: "host", deviceId: REP },
      path: null
    });
    expect(
      effectiveRunTarget({ kind: "host", deviceId: "device-gone" }, null, LOCAL, null, canonical)
    ).toEqual({
      kind: "resolved",
      target: { kind: "host", deviceId: "device-gone" },
      path: null
    });
  });
});
