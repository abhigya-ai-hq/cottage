/**
 * The removed-device screen.
 *
 * Reached only from a certificate `device_revoked` refusal or a status poll
 * that returns `revoked: true`. The runtime has been moved off the relay, so
 * nothing here syncs. Local chats stay readable and exportable, and the two
 * ways forward are explicit: delete the local identity, or link this install
 * again as a new device.
 */

import { useContext, useState } from "react";
import { Download, ShieldOff } from "lucide-react";
import type { FileSaveOutcome } from "@/ports/file";
import { cn } from "@/utils/utils";
import { M1ExportSourceContext, conversationsArchiveFile, type ExportFile } from "./export";
import { M1Button } from "./ui/M1Button";

export const REMOVED_DEVICE_COPY =
  "This device was removed from your account. Chats already here are still readable; new ones won't arrive. You can delete what's on this device, or link it again.";

export type RemovedDeviceScreenProps = {
  /** Display-only signed-in address; omitted when the session has none. */
  readonly email?: string | null;
  readonly busy: boolean;
  readonly error?: string | null;
  /** Deletes the Account Secret, device key, certificate, and local chats. */
  readonly onDeleteLocalData: () => void;
  /** Starts the link flow; the stored device key and certificate are gone. */
  readonly onRelink: () => void;
  /** Story and test seam; production receives the realm's `FilePort`. */
  readonly save?: (file: ExportFile) => Promise<FileSaveOutcome>;
};

type ExportNotice =
  | { readonly kind: "idle" }
  | { readonly kind: "saved" }
  | { readonly kind: "requested" }
  | { readonly kind: "failed"; readonly reason: string };

function exportNoticeCopy(notice: ExportNotice): string {
  switch (notice.kind) {
    case "saved":
      return "Local threads saved to a file.";
    case "requested":
      return "Download requested. If no file appears, your browser blocked it.";
    case "failed":
      return `Couldn't save: ${notice.reason}`;
    default:
      return "";
  }
}

async function saveUnavailable(): Promise<FileSaveOutcome> {
  return { status: "failed", reason: "Saving isn't available on this device." };
}

export function RemovedDeviceScreen({
  email = null,
  busy,
  error = null,
  onDeleteLocalData,
  onRelink,
  save = saveUnavailable
}: RemovedDeviceScreenProps) {
  const source = useContext(M1ExportSourceContext);
  const records = source?.conversations ?? null;
  const [notice, setNotice] = useState<ExportNotice>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<"delete" | "relink" | null>(null);

  const canExport = records !== null && records.length > 0 && !saving;

  async function exportLocalChats(): Promise<void> {
    if (records === null || records.length === 0 || saving) return;
    setSaving(true);
    try {
      const result = await save(conversationsArchiveFile(records));
      switch (result.status) {
        case "saved":
          setNotice({ kind: "saved" });
          break;
        case "shared":
        case "requested":
          setNotice({ kind: "requested" });
          break;
        case "cancelled":
          setNotice({ kind: "idle" });
          break;
        default:
          setNotice({ kind: "failed", reason: result.reason });
          break;
      }
    } catch {
      setNotice({ kind: "failed", reason: "The file couldn't be saved." });
    } finally {
      setSaving(false);
    }
  }

  const confirmCopy =
    confirming === "delete"
      ? {
          title: "Delete local data?",
          body: "This deletes every thread saved on this device. Threads on your other devices are not affected. To use this device again you'll need to link it or use your recovery key. This can't be undone.",
          action: "Delete local data",
          run: onDeleteLocalData
        }
      : {
          title: "Link this device again?",
          body: "Linking again creates a new device identity without deleting threads stored on this device. The old device stays removed. You will need a link from a device you still control.",
          action: "Link again",
          run: onRelink
        };

  return (
    <section
      aria-labelledby="m1-removed-device-title"
      data-testid="m1-removed-device"
      className="flex w-full flex-col gap-6"
    >
      <div className="flex flex-col gap-2">
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3">
          <ShieldOff className="h-5 w-5" aria-hidden="true" />
        </span>
        <h1
          id="m1-removed-device-title"
          className="text-balance font-sans text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em] text-m1-ink"
        >
          This device was removed
        </h1>
        <p className="max-w-[44ch] text-pretty text-m1-sm leading-5 text-m1-ink-2">
          {REMOVED_DEVICE_COPY}
        </p>
        <p className="max-w-[44ch] text-pretty text-m1-xs leading-5 text-m1-ink-3">
          Linking again doesn't change anything about your account.
        </p>
        {email === null ? null : (
          <p className="break-words text-m1-xs text-m1-ink-3">
            Signed in as <span className="text-m1-ink-2">{email}</span>
          </p>
        )}
      </div>

      <div className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-4">
        <div className="flex flex-col gap-1">
          <p className="text-m1-sm font-semibold text-m1-ink">Chats already on this device</p>
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            {records === null
              ? "Threads couldn't be read on this device, so export isn't available."
              : records.length === 0
                ? "There are no downloaded threads on this device."
                : `${records.length} thread${records.length === 1 ? "" : "s"} still readable here. Nothing new will arrive.`}
          </p>
        </div>

        {records !== null && records.length > 0 ? (
          <ul aria-label="Local chats" className="flex flex-col">
            {records.slice(0, 5).map((record) => (
              <li
                key={record.id}
                className="truncate border-b border-m1-line py-1.5 text-m1-sm text-m1-ink-2 last:border-b-0"
              >
                {record.title.trim() === "" ? "Untitled thread" : record.title}
              </li>
            ))}
            {records.length > 5 ? (
              <li className="py-1.5 text-m1-xs text-m1-ink-3">and {records.length - 5} more</li>
            ) : null}
          </ul>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            onClick={() => void exportLocalChats()}
            disabled={!canExport}
            aria-busy={saving}
            data-testid="m1-removed-export"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Export local chats
          </M1Button>
          <p
            role="status"
            data-testid="m1-removed-export-notice"
            className={cn(
              "text-pretty text-m1-xs leading-5 text-m1-ink-2",
              notice.kind === "idle" && "sr-only"
            )}
          >
            {exportNoticeCopy(notice)}
          </p>
        </div>
      </div>

      {confirming === null ? (
        <div className="flex flex-col gap-3">
          <M1Button
            type="button"
            size="lg"
            className="w-full"
            onClick={() => setConfirming("relink")}
            disabled={busy}
            data-testid="m1-removed-relink"
          >
            Link this device again
          </M1Button>
          <M1Button
            type="button"
            variant="ghost"
            size="md"
            className="self-start px-2 text-m1-danger"
            onClick={() => setConfirming("delete")}
            disabled={busy}
            data-testid="m1-removed-delete"
          >
            Delete local data
          </M1Button>
        </div>
      ) : (
        <div
          role="alertdialog"
          aria-label={confirmCopy.title}
          data-testid="m1-removed-confirm"
          className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-4"
        >
          <div className="flex flex-col gap-1">
            <p className="text-m1-body font-semibold text-m1-ink">{confirmCopy.title}</p>
            <p className="text-pretty text-m1-sm leading-5 text-m1-ink-2">{confirmCopy.body}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <M1Button
              autoFocus
              type="button"
              variant="secondary"
              size="md"
              onClick={() => setConfirming(null)}
              disabled={busy}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="danger"
              size="md"
              onClick={confirmCopy.run}
              disabled={busy}
              data-testid="m1-removed-confirm-button"
            >
              {confirmCopy.action}
            </M1Button>
          </div>
        </div>
      )}

      {error !== null ? (
        <p role="alert" className="text-m1-sm text-m1-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
