import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject
} from "react";
import type {
  FeedbackKind,
  FeedbackPlatform,
  FeedbackPort,
  FeedbackSubmitResult
} from "@/ports/feedback";
import { cn } from "@/utils/utils";
import { useIsCompactLayout } from "../useIsCompactLayout";
import { M1Button } from "../ui/M1Button";
import { M1Field, M1Textarea } from "../ui/M1Field";
import { M1Sheet } from "../ui/M1Sheet";

export interface FeedbackSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialKind?: FeedbackKind;
  port: FeedbackPort;
  platform: FeedbackPlatform;
  appVersion: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const TITLE_MAX = 120;
const DETAILS_MAX = 4000;

const COPY: Record<
  FeedbackKind,
  {
    readonly label: string;
    readonly titleLabel: string;
    readonly detailsLabel: string;
    readonly titlePlaceholder: string;
  }
> = {
  bug: {
    label: "Bug",
    titleLabel: "Summary",
    detailsLabel: "What happened?",
    titlePlaceholder: "e.g. Sign-in fails after update"
  },
  feature: {
    label: "Feature request",
    titleLabel: "Summary",
    detailsLabel: "What do you want?",
    titlePlaceholder: "e.g. Schedule messages"
  },
  connector: {
    label: "New app",
    titleLabel: "App or service",
    detailsLabel: "What should Cottage do with it?",
    titlePlaceholder: "e.g. Linear"
  }
};

const KINDS: readonly FeedbackKind[] = ["bug", "feature", "connector"];

const PRIVACY_NOTE =
  "Feedback is stored on Cottage's servers. Don't include passwords, keys, or private data.";

const SUCCESS_COPY = "Thanks. Your feedback was sent to the Cottage team.";

const RESULT_ERRORS: Record<Exclude<FeedbackSubmitResult["kind"], "ok">, string> = {
  unauthenticated: "Sign in again to send feedback.",
  invalid: "Check the fields and try again.",
  rate_limited: "You've sent several requests in the last hour. Try again later.",
  unavailable: "Feedback isn't available right now.",
  network: "Couldn't send. Check your connection and try again.",
  unknown: "Couldn't send. Try again."
};

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function emptyTitleError(kind: FeedbackKind): string {
  return kind === "connector" ? "Add an app or service." : "Add a summary.";
}

function titleLimitError(kind: FeedbackKind): string {
  return `Keep the ${kind === "connector" ? "app or service" : "summary"} to ${TITLE_MAX} characters or fewer.`;
}

function detailsLimitError(): string {
  return `Keep details to ${DETAILS_MAX} characters or fewer.`;
}

/**
 * One surface for every kind of feedback. The outer component remounts the
 * session on every fresh open, so a draft, a result, or an in-flight send never
 * carries over to the next visit.
 */
export function FeedbackSheet(props: FeedbackSheetProps) {
  const { open } = props;
  const [wasOpen, setWasOpen] = useState(open);
  const [session, setSession] = useState(0);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSession((current) => current + 1);
  }

  return <FeedbackSheetSession key={session} {...props} />;
}

function FeedbackSheetSession({
  open,
  onOpenChange,
  initialKind = "feature",
  port,
  platform,
  appVersion,
  returnFocusRef
}: FeedbackSheetProps) {
  const compact = useIsCompactLayout();
  const [kind, setKind] = useState<FeedbackKind>(initialKind);
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [titleError, setTitleError] = useState<string | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const requestRef = useRef(0);
  const kindRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const copy = COPY[kind];

  // Closing drops any reply that is still in flight. Unmounting does the same
  // for a reopen that remounts this session.
  useEffect(() => {
    if (!open) requestRef.current += 1;
  }, [open]);

  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    []
  );

  function chooseKind(next: FeedbackKind): void {
    setKind(next);
    setTitleError(null);
    setDetailsError(null);
  }

  function handleKindKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (delta === 0) return;
    event.preventDefault();
    const nextIndex = (index + delta + KINDS.length) % KINDS.length;
    const next = KINDS[nextIndex];
    if (next === undefined) return;
    chooseKind(next);
    kindRefs.current[nextIndex]?.focus();
  }

  function validate(): boolean {
    const trimmedTitle = title.trim();
    const trimmedDetails = details.trim();
    const nextTitleError =
      trimmedTitle.length === 0
        ? emptyTitleError(kind)
        : codePointLength(trimmedTitle) > TITLE_MAX
          ? titleLimitError(kind)
          : null;
    const nextDetailsError =
      trimmedDetails.length === 0
        ? "Add details."
        : codePointLength(trimmedDetails) > DETAILS_MAX
          ? detailsLimitError()
          : null;
    setTitleError(nextTitleError);
    setDetailsError(nextDetailsError);
    return nextTitleError === null && nextDetailsError === null;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending || sent) return;
    if (!validate()) return;

    const trimmedTitle = title.trim();
    const trimmedDetails = details.trim();
    const request = ++requestRef.current;
    setSending(true);
    setSubmitError(null);

    let result: FeedbackSubmitResult;
    try {
      result = await port.submit({
        kind,
        title: trimmedTitle,
        details: trimmedDetails,
        platform,
        appVersion
      });
    } catch {
      result = { kind: "unknown" };
    }

    if (requestRef.current !== request) return;
    setSending(false);
    if (result.kind === "ok") {
      setSent(true);
      return;
    }
    setSubmitError(RESULT_ERRORS[result.kind] ?? RESULT_ERRORS.unknown);
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Send feedback"
      description="Report a bug or ask for something Cottage should do."
      side={compact ? "bottom" : "center"}
      width={compact ? undefined : 560}
      testId="m1-feedback-sheet"
      returnFocusRef={returnFocusRef}
    >
      {sent ? (
        <div className="flex flex-col gap-4">
          <p
            role="status"
            data-testid="m1-feedback-success"
            className="text-m1-sm leading-5 text-m1-ink"
          >
            {SUCCESS_COPY}
          </p>
          <div className="flex justify-end">
            <M1Button
              type="button"
              variant="primary"
              data-testid="m1-feedback-done"
              onClick={() => onOpenChange(false)}
            >
              Done
            </M1Button>
          </div>
        </div>
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
          <div className="flex flex-col gap-2">
            <div
              role="radiogroup"
              aria-label="Feedback kind"
              className="grid h-8 grid-cols-3 gap-1 rounded-m1-md bg-m1-surface-2 p-0.5"
            >
              {KINDS.map((value, index) => {
                const active = kind === value;
                return (
                  <button
                    key={value}
                    ref={(node) => {
                      kindRefs.current[index] = node;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    tabIndex={active ? 0 : -1}
                    data-testid={`m1-feedback-kind-${value}`}
                    disabled={sending}
                    onClick={() => chooseKind(value)}
                    onKeyDown={(event) => handleKindKeyDown(event, index)}
                    className={cn(
                      "relative h-7 rounded-m1-xs text-m1-sm leading-4 transition-[background-color,color] duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-1 focus-visible:ring-offset-m1-surface-2 disabled:pointer-events-none",
                      active
                        ? sending
                          ? "bg-m1-disabled font-semibold text-m1-disabled-ink"
                          : "bg-m1-signal font-semibold text-m1-on-signal"
                        : "font-medium text-m1-ink-2 hover:bg-m1-surface hover:text-m1-ink",
                      sending && "cursor-not-allowed"
                    )}
                  >
                    {COPY[value].label}
                  </button>
                );
              })}
            </div>
          </div>

          <M1Field
            label={copy.titleLabel}
            value={title}
            placeholder={copy.titlePlaceholder}
            data-testid="m1-feedback-title"
            labelTrailing={
              <span className="m1-tabular shrink-0 text-m1-xs leading-5 text-m1-ink-3">
                {codePointLength(title)}/{TITLE_MAX}
              </span>
            }
            error={titleError ?? undefined}
            onChange={(event) => {
              setTitle(event.target.value);
              setTitleError(null);
            }}
          />

          <M1Textarea
            label={copy.detailsLabel}
            value={details}
            rows={6}
            data-testid="m1-feedback-details"
            labelTrailing={
              <span className="m1-tabular shrink-0 text-m1-xs leading-5 text-m1-ink-3">
                {codePointLength(details)}/{DETAILS_MAX}
              </span>
            }
            error={detailsError ?? undefined}
            onChange={(event) => {
              setDetails(event.target.value);
              setDetailsError(null);
            }}
          />

          <p className="text-m1-xs leading-5 text-m1-ink-3">{PRIVACY_NOTE}</p>

          {submitError === null ? null : (
            <p
              role="alert"
              data-testid="m1-feedback-error"
              className="text-m1-sm leading-5 text-m1-danger"
            >
              {submitError}
            </p>
          )}

          <div className="flex justify-end">
            <M1Button
              type="submit"
              variant="primary"
              disabled={sending}
              aria-busy={sending}
              data-testid="m1-feedback-submit"
            >
              Send feedback
            </M1Button>
          </div>
        </form>
      )}
    </M1Sheet>
  );
}
