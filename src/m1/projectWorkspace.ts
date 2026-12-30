/**
 * The folder a project's new agent sessions run in, on this device only.
 *
 * A folder path is meaningless on another machine: the same project opened on a
 * laptop and a phone must be able to name different roots, and a sign-out must
 * not carry a path to the next account. The value therefore lives in the same
 * browser-profile storage the trust pins use, under its own versioned key, and
 * never syncs with the project row.
 *
 * The document is one small record so a future version can migrate instead of
 * guessing: `{ version: 1, roots: { [projectId]: path } }`. Anything unreadable
 * — corrupt JSON, another version, a value that is not a record — reads as no
 * roots at all. A refused write reports false rather than throwing, so the
 * surface can say the folder was not saved instead of pretending it was.
 */

export const M1_PROJECT_WORKSPACE_STORAGE_KEY = "cottage.m1.project.workspace.v1";

export const M1_PROJECT_WORKSPACE_VERSION = 1;

/** The two storage operations this module needs. */
export type ProjectWorkspaceStorage = Pick<Storage, "getItem" | "setItem">;

/** One project id to the folder this device chose for it. */
export type ProjectRoots = Readonly<Record<string, string>>;

interface ProjectWorkspaceDocument {
  readonly version: number;
  readonly roots: ProjectRoots;
}

const EMPTY_ROOTS: ProjectRoots = Object.freeze({});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The stored roots, or none when the document is absent or unreadable. */
export function readProjectRoots(storage: ProjectWorkspaceStorage | null): ProjectRoots {
  if (storage === null) return EMPTY_ROOTS;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_PROJECT_WORKSPACE_STORAGE_KEY);
  } catch {
    return EMPTY_ROOTS;
  }
  if (raw === null) return EMPTY_ROOTS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_ROOTS;
  }
  if (!isRecord(parsed)) return EMPTY_ROOTS;
  if (parsed.version !== M1_PROJECT_WORKSPACE_VERSION) return EMPTY_ROOTS;
  if (!isRecord(parsed.roots)) return EMPTY_ROOTS;

  const roots: Record<string, string> = {};
  for (const [projectId, root] of Object.entries(parsed.roots)) {
    if (projectId.trim() === "") continue;
    if (typeof root !== "string") continue;
    const trimmed = root.trim();
    if (trimmed === "") continue;
    roots[projectId] = trimmed;
  }
  return roots;
}

/** One project's folder, or null when this device has not chosen one. */
export function getProjectRoot(
  storage: ProjectWorkspaceStorage | null,
  projectId: string
): string | null {
  if (projectId.trim() === "") return null;
  return readProjectRoots(storage)[projectId] ?? null;
}

function write(storage: ProjectWorkspaceStorage | null, roots: ProjectRoots): boolean {
  if (storage === null) return false;
  const document: ProjectWorkspaceDocument = {
    version: M1_PROJECT_WORKSPACE_VERSION,
    roots
  };
  try {
    storage.setItem(M1_PROJECT_WORKSPACE_STORAGE_KEY, JSON.stringify(document));
    return true;
  } catch {
    return false;
  }
}

/**
 * Records one project's folder for this device. A blank project id or a blank
 * path is refused, and so is a store that cannot take the write; the caller
 * decides what to say.
 */
export function setProjectRoot(
  storage: ProjectWorkspaceStorage | null,
  projectId: string,
  root: string
): boolean {
  const id = projectId.trim();
  const path = root.trim();
  if (id === "" || path === "") return false;

  const roots = readProjectRoots(storage);
  return write(storage, { ...roots, [id]: path });
}

/**
 * Forgets one project's folder on this device, so its next session runs in the
 * app-managed workspace again. Clearing a project that has no root is a no-op
 * that still succeeds when the store can be written.
 */
export function clearProjectRoot(
  storage: ProjectWorkspaceStorage | null,
  projectId: string
): boolean {
  const id = projectId.trim();
  if (id === "") return false;

  const roots = readProjectRoots(storage);
  if (!(id in roots)) return storage !== null;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(roots)) {
    if (key !== id) next[key] = value;
  }
  return write(storage, next);
}
