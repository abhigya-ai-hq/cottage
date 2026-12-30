/**
 * The legal and provenance documents shipped with Cottage.
 *
 * The desktop and mobile installers bundle the source files as Tauri resources
 * under `legal/`. The app also imports the same files as text so the Help &
 * about sheet can display and save them without a platform file browser. One
 * source file feeds both, so the viewer and the installer cannot drift apart.
 */

import licenseText from "../../../LICENSE?raw";
import noticeText from "../../../NOTICE?raw";
import thirdPartyText from "../../../THIRD_PARTY_NOTICES.md?raw";
import upstreamText from "../../../UPSTREAM.md?raw";
import dataFlowsText from "../../../docs/data-flows.md?raw";
import type { FileSaveOutcome } from "@/ports/file";

export const APP_NAME = "Cottage";
export const APP_VERSION = "0.1.0";
export const APP_LICENSE = "MIT";

export type LegalDocId = "license" | "notice" | "thirdParty" | "upstream" | "dataFlows";

export interface LegalDoc {
  readonly id: LegalDocId;
  readonly title: string;
  readonly fileName: string;
  readonly mime: string;
  readonly text: string;
}

const TEXT_MIME = "text/plain;charset=utf-8";
const MARKDOWN_MIME = "text/markdown;charset=utf-8";

export const LEGAL_DOCS: readonly LegalDoc[] = [
  {
    id: "license",
    title: "Cottage license",
    fileName: "LICENSE",
    mime: TEXT_MIME,
    text: licenseText
  },
  {
    id: "notice",
    title: "Notice",
    fileName: "NOTICE",
    mime: TEXT_MIME,
    text: noticeText
  },
  {
    id: "thirdParty",
    title: "Third-party notices",
    fileName: "THIRD_PARTY_NOTICES.md",
    mime: MARKDOWN_MIME,
    text: thirdPartyText
  },
  {
    id: "upstream",
    title: "Upstream provenance",
    fileName: "UPSTREAM.md",
    mime: MARKDOWN_MIME,
    text: upstreamText
  },
  {
    id: "dataFlows",
    title: "Data flows",
    fileName: "data-flows.md",
    mime: MARKDOWN_MIME,
    text: dataFlowsText
  }
];

export function legalDoc(id: LegalDocId): LegalDoc {
  const doc = LEGAL_DOCS.find((entry) => entry.id === id);
  if (doc === undefined) throw new Error(`Unknown legal document: ${id}`);
  return doc;
}

/** The copy shown after asking the platform to save a legal document. */
export function legalSaveNotice(outcome: FileSaveOutcome, fileName: string): string {
  switch (outcome.status) {
    case "saved":
      return `Saved ${fileName}.`;
    case "shared":
      return `Shared ${fileName}.`;
    case "requested":
      return `Downloading ${fileName}. If nothing appears, check your browser's download settings.`;
    case "cancelled":
      return "Save cancelled. Nothing was written.";
    case "failed":
      return outcome.reason.trim() !== "" ? outcome.reason : "Couldn't save the file. Try again.";
  }
}
