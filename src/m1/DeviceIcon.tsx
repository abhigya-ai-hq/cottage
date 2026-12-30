import { Laptop, Monitor, MonitorSmartphone, Server, Smartphone, Tablet } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { DeviceFormFactor } from "./deviceFormFactor";

const ICONS: Record<DeviceFormFactor, LucideIcon> = {
  phone: Smartphone,
  tablet: Tablet,
  laptop: Laptop,
  desktop: Monitor,
  server: Server,
  unknown: MonitorSmartphone
};

/**
 * A decorative form-factor glyph. It carries no accessible name and never
 * states anything a screen reader should announce, so it is hidden from
 * assistive technology. `data-device-icon` names the form factor for tests and
 * future styling.
 */
export function DeviceIcon({
  formFactor,
  className = "h-4 w-4",
  strokeWidth
}: {
  formFactor: DeviceFormFactor;
  className?: string;
  strokeWidth?: number;
}) {
  const Icon = ICONS[formFactor];
  return (
    <Icon
      aria-hidden="true"
      data-device-icon={formFactor}
      className={className}
      strokeWidth={strokeWidth}
    />
  );
}
