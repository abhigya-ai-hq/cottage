/**
 * QR rendering for the new-device link screen.
 *
 * `qrcode` produces the module matrix; this component draws it as one SVG path
 * with a four-module quiet zone. No canvas, no data URL, and no HTML injection,
 * so it renders the same in the browser and in component tests.
 */

import { useMemo } from "react";
import { create } from "qrcode";

const QUIET_ZONE_MODULES = 4;

export interface QrCodeProps {
  readonly value: string;
  /** Screen-reader label. The payload itself is never announced. */
  readonly label: string;
  readonly className?: string;
}

function modulePath(data: Uint8Array, size: number): string {
  const quiet = QUIET_ZONE_MODULES;
  let path = "";
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] !== 1) continue;
    const x = (index % size) + quiet;
    const y = Math.floor(index / size) + quiet;
    path += `M${x} ${y}h1v1h-1z`;
  }
  return path;
}

export function QrCode({ value, label, className }: QrCodeProps) {
  const matrix = useMemo(() => {
    try {
      const qr = create(value, { errorCorrectionLevel: "M" });
      return {
        size: qr.modules.size,
        path: modulePath(qr.modules.data, qr.modules.size)
      };
    } catch {
      return null;
    }
  }, [value]);

  if (matrix === null || matrix.path === "") {
    return (
      <div
        role="img"
        aria-label={`${label} (the QR code could not be drawn; use the numbers below)`}
        className={className}
      >
        <p className="rounded-m1-lg border border-border/70 bg-muted/30 p-3 text-m1-sm text-muted-foreground">
          The QR code could not be drawn. Use the numbers below instead.
        </p>
      </div>
    );
  }

  const extent = matrix.size + QUIET_ZONE_MODULES * 2;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${extent} ${extent}`}
      className={className}
      shapeRendering="crispEdges"
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>{label}</title>
      <rect width={extent} height={extent} fill="#ffffff" />
      <path d={matrix.path} fill="#000000" />
    </svg>
  );
}
