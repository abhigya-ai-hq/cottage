/**
 * The hand-off between the shared Markdown renderer and the surface that
 * confirms an external link.
 *
 * `MarkdownContent` renders wherever a reply is shown, and a reply's links are
 * model-authored input. The renderer never opens one itself: the nearest
 * provider above it receives every link and owns the question. A renderer with
 * no provider opens nothing at all — failing closed is the point, because a
 * root that forgets the provider must be inert, not silently unguarded.
 *
 * It is a context rather than a module-level callback on purpose: the mounted
 * surface is unambiguous, two roots cannot overwrite each other, and the
 * renderer never has to guess whether a dialog exists.
 */

import { createContext, useContext } from "react";

/** The words the confirmation uses. */
export const EXTERNAL_LINK_COPY = {
  title: "Open external link?",
  addressLabel: "Full address",
  cancel: "Cancel",
  confirm: "Open link",
  blocked: "The browser blocked the link. Copy the address above and open it yourself."
} as const;

/** The words a link with no dialable host uses in place of the host sentence. */
export const EXTERNAL_LINK_NO_HOST_COPY =
  "This link opens another app. It leaves this conversation.";

/**
 * The host the question names, or null when the address has none.
 *
 * `URL.host` is the authority the browser would contact: it keeps a non-default
 * port, drops any `user:password@` prefix, and stays in punycode, so an
 * internationalised name is shown as the ASCII form that will actually be
 * dialled rather than decoded back into something that reads like another site.
 * A `mailto:` or `tel:` address has no host, and an unparseable string has no
 * host either; both get the generic line instead of an invented one.
 */
export function externalLinkHost(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.host === "" ? null : parsed.host;
}

/**
 * Whether `href` stays in this document or on this origin.
 *
 * A fragment, a query, a path (`/settings`, `./guide`, `../guide`) and a bare
 * relative name all resolve against the current document, so none of them
 * leaves the app. A scheme (`https:`, `mailto:`, `tel:`) and a
 * protocol-relative authority (`//host`, `/\host`) do leave it.
 */
export function isInternalHref(href: string): boolean {
  if (href === "") return true;
  if (href.startsWith("#")) return true;
  // `//host` and `/\host` are an authority, not a path on this origin.
  if (/^[\\/]{2}/.test(href)) return false;
  // Any scheme is a hand-off, including mailto: and tel:.
  return !/^[a-z][a-z0-9+.-]*:/i.test(href);
}

/**
 * Asks the mounted surface to confirm `url` before anything opens it.
 *
 * `trigger` is the link that was activated, so the question can hand focus back
 * to the sentence it interrupted. It is `null` when the request has no element
 * behind it.
 */
export type ExternalLinkHandler = (url: string, trigger: HTMLElement | null) => void;

export const ExternalLinkContext = createContext<ExternalLinkHandler | null>(null);

/** The mounted confirmation for this tree, or null when it has none. */
export function useExternalLinkHandler(): ExternalLinkHandler | null {
  return useContext(ExternalLinkContext);
}
