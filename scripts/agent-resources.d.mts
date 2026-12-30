/** Types for `scripts/agent-resources.mjs`. */

export type ResourceMap = Record<string, string>;
export type DesktopOs = "macos" | "linux" | "windows";
export type RequestedOs = DesktopOs | "win32" | string;

export const BASE_RESOURCES: readonly string[];
export const LEGAL_RESOURCES: Readonly<Record<string, string>>;
export const ALL_BASE_RESOURCES: readonly string[];
export const ALL_HELPER_TARGETS: readonly string[];

export function requiredHelpers(os: RequestedOs): string[];
export function helperResourceKey(target: string): string;

export function mergeResources(base: unknown, platform: unknown): ResourceMap;

export function validateConfig(config: {
  base: ResourceMap;
  macos: ResourceMap;
  linux: ResourceMap;
  /** Omitted when `tauri.windows.conf.json` inherits the base resource map. */
  windows?: ResourceMap | null;
}): { base: ResourceMap; macos: ResourceMap; linux: ResourceMap; windows: ResourceMap };

export function validateHelpers(root: string, os: RequestedOs): ResourceMap;

export function validateAssets(root: string): { base: ResourceMap; legal: ResourceMap };

export function currentOs(platform?: string): DesktopOs;

export function main(argv: string[]): number;
