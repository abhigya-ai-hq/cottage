import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/utils/utils";
import { SidebarResizeHandle } from "./SidebarResizeHandle";
import { useSidebarWidth } from "./useSidebarWidth";

export type SidebarRailProps = {
  /** Story/test seed. The product restores the reader's stored width. */
  initialWidth?: number;
  children: ReactNode;
};

/**
 * The column surface: one hairline on the right and one fill ladder. Shared by
 * the expanded rail, the collapsed rail and the peeked panel so the three
 * cannot drift apart (the dark fill in particular is part of the contract).
 */
export const SIDEBAR_SURFACE_CLASS = "border-r border-m1-line bg-m1-rail dark:bg-m1-surface";

/**
 * The desktop rail: the column, its width, and the handle that changes it.
 *
 * The width state lives here rather than in the shell so a drag re-renders this
 * component alone. `children` is the sidebar's content element from the parent
 * render; its identity is stable while only the width changes, so React reuses
 * it and the conversation list is not reconciled on every pointer sample.
 *
 * The rail is also where the width is restored: collapsing unmounts the rail,
 * so the committed width is read back from storage on the next mount rather
 * than being parked in a shell state that never renders it.
 *
 * One width source: until the reader chooses a width, the rail renders the
 * token (`17.5rem`) with no inline override. The token follows the root
 * font-size, so the default rail is 280/297.5/315px at an 16/17/18px root.
 * An inline pixel width appears only for a chosen width, or when the viewport
 * clamp has to narrow the rem default.
 */
export function SidebarRail({ initialWidth, children }: SidebarRailProps) {
  const { width, defaultWidth, minWidth, maxWidth, isDefault, setWidth, resetWidth } =
    useSidebarWidth(initialWidth);
  const usesToken = isDefault && width === defaultWidth;

  return (
    <aside
      id="m1-sidebar"
      aria-label="Thread history"
      data-testid="m1-sidebar"
      data-m1-app
      style={usesToken ? undefined : ({ "--m1-sidebar-w": `${width}px` } as CSSProperties)}
      // No width transition: the rail is direct manipulation and DESIGN.md
      // only permits animating transform and opacity. The class is explicit so
      // a shell-level transition cannot start animating the column.
      //
      // The aside is the whole column: flush to the window's top and left,
      // separated from the chat by one hairline. No gutter, radius or shadow:
      // `docs/design/sidebar-flush.md` records the replacement of the card.
      className={cn(
        "relative z-10 hidden h-full w-[var(--m1-sidebar-w)] shrink-0 transition-none md:block",
        SIDEBAR_SURFACE_CLASS
      )}
    >
      {/* Before the content in the DOM, so the splitter precedes every
          conversation row in the tab order. It is absolutely positioned on the
          column's right edge, so this does not move the visible seam. */}
      <SidebarResizeHandle
        width={width}
        minWidth={minWidth}
        maxWidth={maxWidth}
        onChange={setWidth}
        onReset={resetWidth}
      />
      {children}
    </aside>
  );
}
