/** Native wire contract facade; bundled callers import the split modules directly. */
export * from "./nativeLegacy";
export {
  RELEASE_FLOOR_ADMIT_COMMAND,
  admitViaNative,
  admitViaNativeForConnection,
  parseNativeAdmittedRelease,
  type NativeAdmittedRelease
} from "./admissionNative";
