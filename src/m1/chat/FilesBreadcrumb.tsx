/**
 * The trail above a file listing. The root is the chat or project workspace;
 * each later segment is a folder the reader opened. Back sits before the trail
 * and is absent at the root, so the first level has no control that cannot act.
 */

import { ArrowLeft, ChevronRight } from "lucide-react";

export interface FilesCrumb {
  name: string;
  path: string;
}

export interface FilesBreadcrumbProps {
  trail: readonly FilesCrumb[];
  /** -1 is the root; otherwise the index of the segment to open. */
  onOpen: (index: number) => void;
  onBack: () => void;
  testId?: string;
}

const ITEM_CLASS =
  "inline-flex min-h-11 shrink-0 items-center px-2 text-m1-xs leading-5 text-m1-ink-3 transition-colors duration-120 ease-m1-out hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8";

export function FilesBreadcrumb({ trail, onOpen, onBack, testId }: FilesBreadcrumbProps) {
  return (
    <div
      data-testid={testId}
      className="flex min-w-0 items-center gap-1 border-b border-m1-line pb-2"
    >
      {trail.length === 0 ? null : (
        <button
          type="button"
          data-testid={testId === undefined ? undefined : `${testId}-back`}
          onClick={onBack}
          className={ITEM_CLASS}
        >
          <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
          Back
        </button>
      )}
      <nav
        aria-label="File path"
        className="flex min-w-0 items-center overflow-x-auto whitespace-nowrap"
      >
        <button
          type="button"
          data-testid={testId === undefined ? undefined : `${testId}-root`}
          aria-current={trail.length === 0 ? "page" : undefined}
          onClick={() => onOpen(-1)}
          className={trail.length === 0 ? `${ITEM_CLASS} font-medium text-m1-ink` : ITEM_CLASS}
        >
          Files
        </button>
        {trail.map((crumb, index) => {
          const current = index === trail.length - 1;
          return (
            <span key={crumb.path} className="flex shrink-0 items-center">
              <ChevronRight className="h-3.5 w-3.5 text-m1-ink-3" aria-hidden="true" />
              <button
                type="button"
                data-testid={testId === undefined ? undefined : `${testId}-crumb-${index}`}
                aria-current={current ? "page" : undefined}
                onClick={() => onOpen(index)}
                title={crumb.name}
                className={current ? `${ITEM_CLASS} font-medium text-m1-ink` : ITEM_CLASS}
              >
                {crumb.name}
              </button>
            </span>
          );
        })}
      </nav>
    </div>
  );
}
