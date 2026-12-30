/**
 * Camera QR scanner for the current link device.
 *
 * This module is imported dynamically and only from the scan path, which is
 * offered only on a phone or tablet. A laptop never loads it.
 *
 * The caller owns the video element and must call the returned handle's `stop`
 * on unmount. The stream is stopped on every error path.
 */

import jsQR from "jsqr";

export type CameraErrorCode = "unsupported" | "denied" | "unavailable";

export class CameraError extends Error {
  readonly code: CameraErrorCode;

  constructor(code: CameraErrorCode) {
    super(
      code === "denied"
        ? "Camera access was blocked."
        : code === "unsupported"
          ? "This device has no camera scanner."
          : "The camera could not be started."
    );
    this.name = "CameraError";
    this.code = code;
  }
}

export interface QrScannerOptions {
  readonly video: HTMLVideoElement;
  readonly onCode: (payload: string) => void;
  readonly mediaDevices?: Pick<MediaDevices, "getUserMedia">;
}

export interface QrScannerHandle {
  stop(): void;
}

const FRAME_INTERVAL_MS = 100;

/**
 * Starts the rear camera and scans frames for a QR code. Resolves once the
 * stream is attached; the first decoded payload stops the scanner and calls
 * `onCode` exactly once.
 */
export async function startQrScanner(options: QrScannerOptions): Promise<QrScannerHandle> {
  const mediaDevices =
    options.mediaDevices ?? (typeof navigator === "undefined" ? undefined : navigator.mediaDevices);
  if (mediaDevices === undefined || typeof mediaDevices.getUserMedia !== "function") {
    throw new CameraError("unsupported");
  }

  let stream: MediaStream;
  try {
    stream = await mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false
    });
  } catch (error) {
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") throw new CameraError("denied");
    throw new CameraError("unavailable");
  }

  const video = options.video;
  let stopped = false;
  let frameRequest = 0;
  let lastFrameAt = 0;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (frameRequest !== 0) {
      cancelAnimationFrame(frameRequest);
      frameRequest = 0;
    }
    for (const track of stream.getTracks()) track.stop();
    if (video.srcObject === stream) video.srcObject = null;
  };

  try {
    video.srcObject = stream;
    video.setAttribute("playsinline", "true");
    video.muted = true;
    await video.play();
  } catch {
    // Without playback there are no frames to read. Do not leave a scanner
    // reporting "Looking for the QR code" over a video that will never paint.
    stop();
    throw new CameraError("unavailable");
  }

  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) {
    stop();
    throw new CameraError("unavailable");
  }

  const scan = (timestamp: number): void => {
    if (stopped) return;
    if (timestamp - lastFrameAt >= FRAME_INTERVAL_MS) {
      lastFrameAt = timestamp;
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (width > 0 && height > 0) {
        canvas.width = width;
        canvas.height = height;
        context.drawImage(video, 0, 0, width, height);
        const image = context.getImageData(0, 0, width, height);
        const result = jsQR(image.data, image.width, image.height, {
          inversionAttempts: "dontInvert"
        });
        if (result !== null && result.data !== "") {
          const payload = result.data;
          stop();
          options.onCode(payload);
          return;
        }
      }
    }
    frameRequest = requestAnimationFrame(scan);
  };

  frameRequest = requestAnimationFrame(scan);
  return { stop };
}

export function cameraErrorMessage(code: CameraErrorCode): string {
  switch (code) {
    case "denied":
      return "Camera access was blocked. Allow camera access in your browser settings, or type the 6-digit code instead.";
    case "unsupported":
      return "This browser cannot open the camera. Type the 6-digit code instead.";
    default:
      return "The camera could not be started. Type the 6-digit code instead.";
  }
}
