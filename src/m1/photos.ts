/**
 * Photo staging and normalization for synced message attachments.
 *
 * A photo is resized and compressed in the page before it is written to its
 * synced `messageAttachment` row or sent in a request. The sealed proxy caps a
 * whole request at 4 MiB, and base64 adds a third on top of the bytes, so the
 * limits here leave room for the prompt and recent conversation history. Each
 * normalized photo fits Evolu's 640,000-byte mutation budget (384 KiB raw per
 * photo, 4 photos per message, 1.5 MiB raw total).
 */

import {
  M1_ATTACHMENT_MAX_COUNT,
  M1_ATTACHMENT_MIME_TYPES,
  M1_DOCUMENT_ACCEPT,
  M1_SYNCED_ATTACHMENT_MAX_BYTES,
  attachmentSizeLabel,
  isAttachmentType,
  normaliseAttachmentType,
  type M1AttachmentFile
} from "./attachments";

const MIB = 1024 * 1024;

export type M1PhotoMimeType = (typeof M1_ATTACHMENT_MIME_TYPES)[number];

/** The largest source file the page will try to decode. */
export const M1_PHOTO_MAX_SOURCE_BYTES = 25 * MIB;
/** Per normalized photo stored in its own synced row. */
export const M1_PHOTO_MAX_BYTES = M1_SYNCED_ATTACHMENT_MAX_BYTES;
/** Per message, summed after normalization; base64 is about 2 MB. */
export const M1_PHOTO_MAX_TOTAL_BYTES = 1.5 * MIB;
export const M1_PHOTO_MAX_COUNT = M1_ATTACHMENT_MAX_COUNT;
export const M1_PHOTO_MAX_EDGE = 1600;
/** Total base64 photo bytes one chat request may carry. */
export const M1_PHOTO_REQUEST_MAX_BASE64 = 2_600_000;

export const M1_PHOTO_FORMATS = "PNG, JPEG or WebP";
export const M1_PHOTO_ACCEPT = `${M1_ATTACHMENT_MIME_TYPES.join(",")},.png,.jpg,.jpeg,.webp`;
export const M1_ATTACHMENT_ACCEPT = `${M1_DOCUMENT_ACCEPT},${M1_PHOTO_ACCEPT}`;
export const M1_UNSUPPORTED_PHOTO_MESSAGE = `That image isn't one Cottage can read. Use a ${M1_PHOTO_FORMATS} photo.`;
export const M1_PHOTO_LIMITS = `${M1_PHOTO_FORMATS} photos · up to ${M1_PHOTO_MAX_COUNT} per message · ${attachmentSizeLabel(M1_PHOTO_MAX_TOTAL_BYTES)} total`;

/** A normalized, staged photo. */
export interface M1PhotoDraft {
  readonly id: string;
  readonly name: string;
  readonly type: M1PhotoMimeType;
  readonly size: number;
  readonly data: string;
}

export type M1PhotoCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "type" | "size" | "count" | "total";
      readonly message: string;
    };

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name
    .slice(dot + 1)
    .trim()
    .toLowerCase();
}

/** The photo type a file is, by declaration or extension, or null when unsupported. */
export function photoTypeForFile(
  file: Pick<M1AttachmentFile, "name" | "type">
): M1PhotoMimeType | null {
  const normalised = normaliseAttachmentType(file.type);
  if (isAttachmentType(normalised)) return normalised as M1PhotoMimeType;
  if (normalised !== "" && normalised !== "application/octet-stream") return null;
  const extension = extensionOf(file.name);
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  return null;
}

/** Whether a file is meant to take the photo path at all. */
export function isPhotoFile(file: Pick<M1AttachmentFile, "name" | "type">): boolean {
  const declared = normaliseAttachmentType(file.type);
  if (declared.startsWith("image/")) return true;
  return photoTypeForFile(file) !== null;
}

export function checkPhoto(file: M1AttachmentFile, staged: readonly M1PhotoDraft[]): M1PhotoCheck {
  if (photoTypeForFile(file) === null) {
    return { ok: false, reason: "type", message: M1_UNSUPPORTED_PHOTO_MESSAGE };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, reason: "size", message: "That photo is empty." };
  }
  if (file.size > M1_PHOTO_MAX_SOURCE_BYTES) {
    return {
      ok: false,
      reason: "size",
      message: `That photo is ${attachmentSizeLabel(file.size)}. The limit is ${attachmentSizeLabel(M1_PHOTO_MAX_SOURCE_BYTES)} per photo.`
    };
  }
  if (staged.length >= M1_PHOTO_MAX_COUNT) {
    return {
      ok: false,
      reason: "count",
      message: `A message can carry ${M1_PHOTO_MAX_COUNT} photos. Remove one first.`
    };
  }
  return { ok: true };
}

export function checkPhotoTotal(
  staged: readonly M1PhotoDraft[],
  photo: M1PhotoDraft
): M1PhotoCheck {
  const total = staged.reduce((sum, item) => sum + item.size, 0) + photo.size;
  if (total > M1_PHOTO_MAX_TOTAL_BYTES) {
    return {
      ok: false,
      reason: "total",
      message: `Those photos would total over ${attachmentSizeLabel(M1_PHOTO_MAX_TOTAL_BYTES)}, the limit for one message.`
    };
  }
  if (photo.size > M1_PHOTO_MAX_BYTES) {
    return {
      ok: false,
      reason: "size",
      message: `That photo is ${attachmentSizeLabel(photo.size)} after resizing. The limit is ${attachmentSizeLabel(M1_PHOTO_MAX_BYTES)} per photo.`
    };
  }
  return { ok: true };
}

function base64Size(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === "string" ? reader.result : "";
      const comma = value.indexOf(",");
      if (comma === -1) {
        reject(new Error("Photo could not be read."));
        return;
      }
      resolve(value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Photo could not be read."));
    reader.readAsDataURL(blob);
  });
}

function fileToBase64(file: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") return blobToBase64(file);
  return file.arrayBuffer().then((buffer) => {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  });
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(M1_UNSUPPORTED_PHOTO_MESSAGE));
    };
    image.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Decode, orient, resize and compress one photo into the stored shape.
 * The browser applies EXIF orientation while decoding the image element.
 */
export async function normalizePhotoFile(file: File): Promise<M1PhotoDraft> {
  const type = photoTypeForFile(file);
  if (type === null) throw new Error(M1_UNSUPPORTED_PHOTO_MESSAGE);
  if (file.size <= 0) throw new Error("That photo is empty.");
  if (file.size > M1_PHOTO_MAX_SOURCE_BYTES) {
    throw new Error(
      `That photo is ${attachmentSizeLabel(file.size)}. The limit is ${attachmentSizeLabel(M1_PHOTO_MAX_SOURCE_BYTES)} per photo.`
    );
  }

  const image = await loadImageFromBlob(file);
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  const name = file.name.trim().slice(0, 200) || "Photo";

  let data: string;
  let outputType: M1PhotoMimeType;
  let outputSize: number;

  const scale = Math.min(1, M1_PHOTO_MAX_EDGE / Math.max(width, height));
  if (scale === 1 && file.size <= M1_PHOTO_MAX_BYTES) {
    data = await fileToBase64(file);
    outputType = type;
    outputSize = base64Size(data);
  } else {
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("This device cannot resize photos.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, targetWidth, targetHeight);
    context.drawImage(image, 0, 0, targetWidth, targetHeight);

    const candidates: Array<{ mime: M1PhotoMimeType; quality?: number }> =
      type === "image/png"
        ? [
            { mime: "image/png" },
            { mime: "image/jpeg", quality: 0.88 },
            { mime: "image/jpeg", quality: 0.72 },
            { mime: "image/jpeg", quality: 0.58 },
            { mime: "image/jpeg", quality: 0.46 },
            { mime: "image/jpeg", quality: 0.36 }
          ]
        : [
            { mime: "image/webp", quality: 0.86 },
            { mime: "image/jpeg", quality: 0.86 },
            { mime: "image/jpeg", quality: 0.72 },
            { mime: "image/jpeg", quality: 0.58 },
            { mime: "image/jpeg", quality: 0.46 },
            { mime: "image/jpeg", quality: 0.36 }
          ];
    let encoded: { blob: Blob; mime: M1PhotoMimeType } | null = null;
    let lastBlob: Blob | null = null;
    for (const candidate of candidates) {
      const blob = await canvasToBlob(canvas, candidate.mime, candidate.quality);
      if (blob === null) continue;
      // A browser that cannot encode the requested MIME silently returns PNG.
      const mime: M1PhotoMimeType =
        blob.type === "image/png" || blob.type === "image/jpeg" || blob.type === "image/webp"
          ? blob.type
          : candidate.mime;
      lastBlob = blob;
      if (blob.size <= M1_PHOTO_MAX_BYTES) {
        encoded = { blob, mime };
        break;
      }
    }
    if (encoded === null && lastBlob !== null && lastBlob.size <= M1_PHOTO_MAX_BYTES) {
      encoded = {
        blob: lastBlob,
        mime: lastBlob.type === "image/png" ? "image/png" : "image/jpeg"
      };
    }
    if (encoded === null) {
      throw new Error("That photo couldn't be made small enough to send.");
    }
    outputType = encoded.mime;
    data = await fileToBase64(encoded.blob);
    outputSize = base64Size(data);
  }

  return {
    id: crypto.randomUUID(),
    name,
    type: outputType,
    size: outputSize,
    data
  };
}

/** Build a normalized draft from a seam's plain result, for tests and fixtures. */
export function photoDraftFromResult(
  file: Pick<File, "name">,
  result: Pick<M1PhotoDraft, "type" | "data">
): M1PhotoDraft {
  const size = base64Size(result.data);
  return {
    id: crypto.randomUUID(),
    name: file.name.trim().slice(0, 200) || "Photo",
    type: result.type,
    size,
    data: result.data
  };
}

/** The live-region sentence for staged photos. */
export function photoAnnouncement(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? "1 photo attached, will be sent with your message"
    : `${count} photos attached, will be sent with your message`;
}
