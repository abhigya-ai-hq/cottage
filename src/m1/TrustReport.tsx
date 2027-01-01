import { useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { cn } from "@/utils/utils";
import { M1Button } from "./ui/M1Button";
import { redactForDisplay } from "./redact";
import {
  trustBlockedByDigest,
  trustDialogDescription,
  trustDialogTitle,
  trustFailureAfterSend,
  trustFailureBeforeSend,
  trustProtectionFacts,
  type TrustState
} from "./trustStatus";

/**
 * The card's meta line. A check minutes old reads as "2 min ago"; an old one
 * falls back to the date, because "checked 4319 min ago" is not a phrase.
 */
function checkedLabel(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "Checked just now";
  if (minutes < 60) return `Checked ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Checked ${hours} h ago`;

  try {
    return `Checked ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date)}`;
  } catch {
    return "Checked recently";
  }
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function copy(): Promise<void> {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      onClick={() => void copy()}
      className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-m1-xs text-m1-ink-3 transition-[background-color,color] duration-120 ease-m1-out after:absolute after:-inset-2.5 after:content-[''] hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      )}
    </button>
  );
}

/**
 * The trust card: one verdict, one sentence, three plain facts. The digest and
 * the verifier live behind no disclosure because they are not needed to decide
 * anything here; the only state that asks for a decision, a changed or
 * unreadable pin, shows the two measurements beside it.
 */
export function TrustReport({
  trust,
  onRetry,
  onAcceptDigest
}: {
  trust: TrustState;
  onRetry: () => void;
  /** Records the observed digest as accepted. Only reachable while blocked. */
  onAcceptDigest: () => void;
}) {
  const summary = trust.summary;
  const failed = trust.status === "failed";
  const connecting = trust.status === "connecting";
  const verified = trust.status === "verified";
  const digestBlocked = trustBlockedByDigest(trust);

  const title = trustDialogTitle(trust.status, trust.digestTrust);
  const description = trustDialogDescription(trust.status, summary?.host, trust.digestTrust);
  const checked = verified ? checkedLabel(summary?.verifiedAt) : null;

  return (
    <div data-testid="m1-trust-report" className="flex flex-col gap-4">
      {digestBlocked ? (
        <div
          data-testid="m1-trust-digest-block"
          className="flex flex-col gap-3 rounded-m1-lg bg-m1-surface-2 px-4 py-3"
        >
          <div className="flex flex-col gap-1">
            <p className="text-m1-sm font-medium leading-5 text-m1-ink">
              {trust.digestTrust === "changed"
                ? "The attested code digest changed"
                : "The saved code digest could not be read"}
            </p>
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              {trust.digestTrust === "changed"
                ? "The digest measures the code running in the AI service, and every prompt is sealed to the key that code holds. Accept only if you expected this deployment."
                : "Cottage does not replace a saved digest on its own, because an unreadable record looks the same as a tampered one. Accepting stores the digest attested now."}
            </p>
          </div>
          <dl className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
              <dt className="text-m1-2xs font-medium leading-4 text-m1-ink-3">
                {trust.digestTrust === "changed" ? "Previously accepted" : "Saved digest"}
              </dt>
              <dd className="flex min-w-0 items-start gap-1">
                <span className="m1-mono min-w-0 break-all text-m1-2xs leading-4 text-m1-ink">
                  {trust.previousDigest ?? "Unreadable"}
                </span>
                {trust.previousDigest ? (
                  <CopyButton value={trust.previousDigest} label="previous digest" />
                ) : null}
              </dd>
            </div>
            <div className="flex flex-col gap-1">
              <dt className="text-m1-2xs font-medium leading-4 text-m1-ink-3">Now attested</dt>
              <dd className="flex min-w-0 items-start gap-1">
                <span className="m1-mono min-w-0 break-all text-m1-2xs leading-4 text-m1-ink">
                  {summary?.codeDigest ?? "Not reported"}
                </span>
                {summary?.codeDigest ? (
                  <CopyButton value={summary.codeDigest} label="attested digest" />
                ) : null}
              </dd>
            </div>
          </dl>
          {trust.digestAcceptFailed ? (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              The new digest could not be saved in this browser, so chat stays off. Free storage and
              try again.
            </p>
          ) : null}
        </div>
      ) : null}

      <section
        data-testid="m1-trust-card"
        aria-labelledby="m1-trust-card-title"
        className="flex flex-col gap-4 rounded-m1-lg bg-m1-surface-2 px-4 py-4"
      >
        <div className="flex flex-wrap items-baseline gap-2">
          <h3
            id="m1-trust-card-title"
            className={cn("font-medium leading-6 text-m1-ink", failed && "text-m1-danger")}
          >
            {title}
          </h3>
          {checked === null ? null : (
            <p
              data-testid="m1-trust-checked"
              className="ml-auto shrink-0 text-m1-xs leading-5 text-m1-ink-3"
            >
              {checked}
            </p>
          )}
        </div>

        {failed && trust.error ? (
          <p className="break-words text-m1-body leading-6 text-m1-ink">
            {redactForDisplay(trust.error.message)}
          </p>
        ) : null}

        <p data-testid="m1-trust-caveat" className="text-m1-body leading-6 text-m1-ink-2">
          {description}
        </p>

        {failed ? (
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            {trust.requestStarted ? trustFailureAfterSend : trustFailureBeforeSend}
          </p>
        ) : null}

        {verified ? (
          <ul data-testid="m1-trust-facts" className="flex flex-col gap-2">
            {trustProtectionFacts.map((fact) => (
              <li key={fact} className="flex gap-2 text-m1-xs leading-5 text-m1-ink-2">
                <span className="flex h-5 shrink-0 items-center">
                  <Check
                    className="h-3.5 w-3.5 text-m1-verify"
                    aria-hidden="true"
                    strokeWidth={1.5}
                  />
                </span>
                <span className="min-w-0">{fact}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <p data-testid="m1-trust-mechanism" className="text-m1-xs leading-5 text-m1-ink-3">
          Shell commands stay sandboxed to the project folder. Web search sends queries and page
          addresses through Kagi outside the secure environment. Both live in the composer.
        </p>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        {digestBlocked ? (
          <M1Button
            type="button"
            variant="primary"
            size="default"
            onClick={onAcceptDigest}
            aria-label={
              trust.digestTrust === "unreadable" ? "Use this fingerprint" : "Use the new version"
            }
          >
            {trust.digestTrust === "unreadable" ? "Use this fingerprint" : "Use the new version"}
          </M1Button>
        ) : null}
        {connecting ? null : (
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            onClick={onRetry}
            aria-label="Check again"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Check again
          </M1Button>
        )}
      </div>
    </div>
  );
}
