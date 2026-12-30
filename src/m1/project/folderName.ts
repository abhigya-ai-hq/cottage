/**
 * A readable project name for a folder the reader just chose.
 *
 * A project is named, not pathed: the folder stays a per-device fact, so the
 * name is the only part of the path that travels. The last segment is the
 * name a person recognises, and a path that names no folder still needs a row
 * the project list can show.
 */

const FALLBACK_NAME = "New project";

export function projectNameFromFolder(path: string): string {
  const segments = path
    .trim()
    .split(/[\\/]+/)
    .filter((segment) => segment.trim() !== "");
  return segments.at(-1)?.trim() || FALLBACK_NAME;
}
