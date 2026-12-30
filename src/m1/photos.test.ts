import { expect, test } from "bun:test";
import { M1_PHOTO_MAX_BYTES, M1_PHOTO_MAX_TOTAL_BYTES, checkPhotoTotal } from "./photos";

function draft(size: number) {
  return {
    id: "photo-1",
    name: "photo.jpg",
    type: "image/jpeg" as const,
    size,
    data: "AAAA"
  };
}

test("a normalized photo is capped so one synced attachment row fits an Evolu mutation", () => {
  expect(M1_PHOTO_MAX_BYTES).toBeLessThanOrEqual(384 * 1024);
  expect(M1_PHOTO_MAX_TOTAL_BYTES).toBeGreaterThanOrEqual(M1_PHOTO_MAX_BYTES);

  const largest = draft(M1_PHOTO_MAX_BYTES);
  expect(checkPhotoTotal([], largest).ok).toBe(true);
  expect(checkPhotoTotal([], draft(M1_PHOTO_MAX_BYTES + 1))).toMatchObject({
    ok: false,
    reason: "size"
  });
});
