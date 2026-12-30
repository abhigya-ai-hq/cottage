import { afterEach, describe, expect, test } from "bun:test";
import { indexedDB } from "fake-indexeddb";
import {
  M1_PHOTO_DATABASE,
  cachedMessagePhotos,
  clearMessagePhotos,
  deleteMessagePhotos,
  isLocalPhoto,
  loadMessagePhotos,
  localPhotoDataUrl,
  localPhotoPart,
  pruneMessagePhotos,
  resetPhotoCacheForTests,
  saveMessagePhotos,
  type LocalPhoto
} from "./photoStore";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

const photo: LocalPhoto = {
  id: "photo-1",
  name: "invoice.png",
  type: "image/png",
  size: 70,
  data: PNG
};

afterEach(async () => {
  resetPhotoCacheForTests();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(M1_PHOTO_DATABASE);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
});

describe("device-local photo store", () => {
  test("saves, caches and reads photos by message id", async () => {
    expect(await loadMessagePhotos("message-1", indexedDB)).toEqual([]);
    await saveMessagePhotos("message-1", [photo], indexedDB);
    resetPhotoCacheForTests();
    expect(cachedMessagePhotos("message-1")).toEqual([]);
    expect(await loadMessagePhotos("message-1", indexedDB)).toEqual([photo]);
    expect(cachedMessagePhotos("message-1")).toEqual([photo]);
    expect(localPhotoDataUrl(photo)).toBe(`data:image/png;base64,${PNG}`);
    expect(localPhotoPart(photo)).toEqual({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${PNG}` }
    });
  });

  test("rejects malformed records and deletes photos with their messages", async () => {
    expect(isLocalPhoto({ ...photo, size: 1 })).toBe(false);
    expect(isLocalPhoto({ ...photo, type: "image/gif" })).toBe(false);
    await saveMessagePhotos("one", [photo], indexedDB);
    await saveMessagePhotos("two", [photo], indexedDB);
    await deleteMessagePhotos(["one"], indexedDB);
    expect(await loadMessagePhotos("one", indexedDB)).toEqual([]);
    expect(cachedMessagePhotos("one")).toEqual([]);
    expect(await loadMessagePhotos("two", indexedDB)).toEqual([photo]);
    await saveMessagePhotos("three", [photo], indexedDB);
    await pruneMessagePhotos(new Set(["two"]), indexedDB);
    expect(await loadMessagePhotos("three", indexedDB)).toEqual([]);
    await clearMessagePhotos(indexedDB);
    expect(await loadMessagePhotos("two", indexedDB)).toEqual([]);
  });
});
