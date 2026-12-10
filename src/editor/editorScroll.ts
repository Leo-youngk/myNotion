/**
 * ProseMirror keeps the caret visible with its own `scrollThreshold` / `scrollMargin` view props and ignores CSS
 * `scroll-padding`. While the mobile toolbar covers the bottom of the scroller, tell ProseMirror how much of the
 * scroller is covered, so a caret that would end up under the toolbar scrolls into view.
 */
const EXTRA_THRESHOLD = 8;
const EXTRA_MARGIN = 16;
/** ProseMirror's own defaults. */
const DEFAULT_THRESHOLD = 0;
const DEFAULT_MARGIN = 5;

export interface ScrollInsets {
  scrollThreshold: { top: number; right: number; bottom: number; left: number };
  scrollMargin: { top: number; right: number; bottom: number; left: number };
}

export function toolbarScrollInsets(toolbarHeight: number): ScrollInsets {
  const covered = toolbarHeight > 0 ? Math.ceil(toolbarHeight) : 0;
  return {
    scrollThreshold: { top: DEFAULT_THRESHOLD, right: DEFAULT_THRESHOLD, left: DEFAULT_THRESHOLD, bottom: covered ? covered + EXTRA_THRESHOLD : DEFAULT_THRESHOLD },
    scrollMargin: { top: DEFAULT_MARGIN, right: DEFAULT_MARGIN, left: DEFAULT_MARGIN, bottom: covered ? covered + EXTRA_MARGIN : DEFAULT_MARGIN },
  };
}

export function applyToolbarScrollInsets(view: { setProps(props: Partial<ScrollInsets>): void }, toolbarHeight: number): void {
  view.setProps(toolbarScrollInsets(toolbarHeight));
}
