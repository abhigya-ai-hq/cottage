/**
 * Device-local photo cache for rows written before photo sync.
 *
 * Current sends store normalized photos in the message row's synced
 * `messageAttachment` table row, so linked devices render and use them. This browser
 * profile's IndexedDB store is kept for legacy rows that only have local
 * photos, keyed by the user message id; transcript and context reads fall back
 * to it only when a row has no attachments.
 */

import { M1_ATTACHMENT_MAX_COUNT, M1_ATTACHMENT_MAX_BYTES } from "./attachments";

export const M1_PHOTO_DATABASE = "cottage-m1-photos";
const STORE_NAME = "photos";
const VERSION = 1;

/** One photo as normalized and kept in this browser profile's legacy cache. */
export interface LocalPhoto {
  readonly id: string;
  readonly name: string;
  readonly type: "image/png" | "image/jpeg" | "image/webp";
  readonly size: number;
  /** Base64 of the file bytes, without a `data:` prefix. */
  readonly data: string;
}

interface PhotoRecord {
  readonly messageId: string;
  readonly photos: readonly LocalPhoto[];
  readonly savedAt: string;
}

/** The narrow IndexedDB surface this module needs; `indexedDB` and fake-indexeddb satisfy it. */
export type PhotoDatabaseFactory = Pick<IDBFactory, "open" | "deleteDatabase">;

const cache = new Map<string, readonly LocalPhoto[]>();
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isLocalPhoto(value: unknown): value is LocalPhoto {
  if (typeof value !== "object" || value === null) return false;
  const photo = value as Record<string, unknown>;
  const type = photo.type;
  if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") return false;
  const data = photo.data;
  const size = photo.size;
  if (typeof data !== "string" || data === "" || data.length % 4 !== 0 || !BASE64.test(data)) {
    return false;
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return false;
  if (size > M1_ATTACHMENT_MAX_BYTES) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if ((data.length / 4) * 3 - padding !== size) return false;
  if (typeof photo.id !== "string" || photo.id === "" || photo.id.length > 200) return false;
  if (typeof photo.name !== "string" || photo.name === "" || photo.name.length > 200) return false;
  return true;
}

/** The data URL an `<img>` or a chat content part can use. */
export function localPhotoDataUrl(photo: Pick<LocalPhoto, "type" | "data">): string {
  return `data:${photo.type};base64,${photo.data}`;
}

/** The OpenAI-compatible content part for one photo. */
export function localPhotoPart(photo: Pick<LocalPhoto, "type" | "data">): {
  readonly type: "image_url";
  readonly image_url: { readonly url: string };
} {
  return { type: "image_url", image_url: { url: localPhotoDataUrl(photo) } };
}

/** Whether a stored record is safe to read back. */
function validPhotos(value: unknown): readonly LocalPhoto[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > M1_ATTACHMENT_MAX_COUNT) {
    return null;
  }
  return value.every(isLocalPhoto) ? (value as LocalPhoto[]) : null;
}

function openDatabase(factory: PhotoDatabaseFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(M1_PHOTO_DATABASE, VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: "messageId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Photo storage could not be opened."));
    request.onblocked = () => reject(new Error("Photo storage is blocked by another tab."));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Photo storage request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Photo storage transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Photo storage transaction was aborted."));
  });
}

function defaultFactory(): PhotoDatabaseFactory | undefined {
  try {
    return (globalThis as { readonly indexedDB?: PhotoDatabaseFactory }).indexedDB;
  } catch {
    return undefined;
  }
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
  factory: PhotoDatabaseFactory | undefined = defaultFactory()
): Promise<T | undefined> {
  if (factory === undefined) throw new Error("Photo storage is unavailable on this device.");
  const database = await openDatabase(factory);
  try {
    const transaction = database.transaction(STORE_NAME, mode);
    const done = transactionDone(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const request = run(store);
    const result = request === undefined ? undefined : await requestResult(request);
    await done;
    return result;
  } finally {
    database.close();
  }
}

/** Save the photos that belong to one message, replacing any previous record. */
export async function saveMessagePhotos(
  messageId: string,
  photos: readonly LocalPhoto[],
  factory?: PhotoDatabaseFactory
): Promise<void> {
  if (photos.length === 0) {
    await deleteMessagePhotos([messageId], factory);
    return;
  }
  if (typeof messageId !== "string" || messageId.trim() === "") {
    throw new Error("A photo needs a message id.");
  }
  if (photos.length > M1_ATTACHMENT_MAX_COUNT || !validPhotos(photos)) {
    throw new Error("The photos to store are not valid.");
  }
  const record: PhotoRecord = {
    messageId,
    photos,
    savedAt: new Date().toISOString()
  };
  await withStore("readwrite", (store) => store.put(record), factory);
  cache.set(messageId, photos);
}

/** Cached copy for a synchronous first paint; the caller can still await the store. */
export function cachedMessagePhotos(messageId: string | undefined): readonly LocalPhoto[] {
  if (messageId === undefined || messageId === "") return [];
  return cache.get(messageId) ?? [];
}

/** Read one message's local photos, or an empty list when none were stored. */
export async function loadMessagePhotos(
  messageId: string,
  factory?: PhotoDatabaseFactory
): Promise<readonly LocalPhoto[]> {
  if (messageId === "") return [];
  const cached = cache.get(messageId);
  if (cached !== undefined) return cached;
  if (defaultFactory() === undefined && factory === undefined) {
    cache.set(messageId, []);
    return [];
  }
  let record: PhotoRecord | undefined;
  try {
    record = await withStore<PhotoRecord | undefined>(
      "readonly",
      (store) => store.get(messageId),
      factory
    );
  } catch {
    return [];
  }
  const photos = validPhotos(record?.photos) ?? [];
  cache.set(messageId, photos);
  return photos;
}

/** Delete the photos belonging to the named message ids. */
export async function deleteMessagePhotos(
  messageIds: readonly string[],
  factory?: PhotoDatabaseFactory
): Promise<void> {
  if (messageIds.length === 0) return;
  for (const id of messageIds) cache.delete(id);
  if (defaultFactory() === undefined && factory === undefined) return;
  await withStore<void>(
    "readwrite",
    (store) => {
      for (const messageId of messageIds) store.delete(messageId);
    },
    factory
  );
}

/** Delete every photo stored on this device. */
export async function clearMessagePhotos(factory?: PhotoDatabaseFactory): Promise<void> {
  cache.clear();
  if (defaultFactory() === undefined && factory === undefined) return;
  await withStore<void>(
    "readwrite",
    (store) => {
      store.clear();
    },
    factory
  );
}

/** Remove local photos whose message no longer exists on this device. */
export async function pruneMessagePhotos(
  knownMessageIds: ReadonlySet<string>,
  factory?: PhotoDatabaseFactory
): Promise<void> {
  for (const id of [...cache.keys()]) {
    if (!knownMessageIds.has(id)) cache.delete(id);
  }
  if (defaultFactory() === undefined && factory === undefined) return;
  const keys =
    (await withStore<IDBValidKey[]>("readonly", (store) => store.getAllKeys(), factory)) ?? [];
  const remove = keys.map(String).filter((id) => !knownMessageIds.has(id));
  if (remove.length > 0) await deleteMessagePhotos(remove, factory);
}

/** Test seam: forget the in-memory cache without touching IndexedDB. */
export function resetPhotoCacheForTests(): void {
  cache.clear();
}
