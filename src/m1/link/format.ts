/** Small display helpers shared by the linking screens and their tests. */

/** `m:ss` for a remaining duration; clamps at zero. */
export function formatCountdown(milliseconds: number): string {
  const total = Math.max(0, Math.ceil(milliseconds / 1_000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * Screen-reader text for the six-digit link code. Reading "482 913" as one
 * number is ambiguous; each digit is announced separately.
 */
export function formatSpokenCode(label: "Link code", code: string): string {
  const digits = code.replace(/\D/g, "");
  return `${label}: ${digits.split("").join(", ")}.`;
}

/** Screen-reader text for the 12-word match phrase. */
export function formatSpokenPhrase(phrase: string): string {
  const words = phrase
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  return `Match phrase: ${words.join(", ")}.`;
}
