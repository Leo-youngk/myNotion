/**
 * Calibrated Notion iOS & Apple HIG motion presets.
 * Critically damped springs (zero chaotic bounce, silky deceleration, 60/120Hz GPU transforms).
 */

export const NOTION_EASE = [0.22, 1, 0.36, 1] as const;

export const NOTION_SPRINGS = {
  /** Dynamic top capsule & pill width/position transitions */
  capsule: {
    type: 'spring' as const,
    stiffness: 480,
    damping: 38,
    mass: 0.76,
  },
  /** iOS Navigation Stack horizontal push / pop for pages, threads, search, settings */
  iosPush: {
    type: 'spring' as const,
    stiffness: 430,
    damping: 40,
    mass: 0.84,
  },
  /** Interactive swipe-back settle spring */
  iosSnapBack: {
    type: 'spring' as const,
    stiffness: 460,
    damping: 38,
    mass: 0.78,
  },
  /** Full-screen iOS modal card expand/collapse for Ask AI */
  iosSheet: {
    type: 'spring' as const,
    stiffness: 390,
    damping: 36,
    mass: 0.86,
  },
  /** iOS 18+ zoom transition: AI card grows out of / shrinks back into the dock pill (Video 02:01-02:07). */
  iosZoom: {
    type: 'spring' as const,
    stiffness: 300,
    damping: 31,
    mass: 0.9,
  },
  /** Zoom card springing back to full size after an aborted pull-down. */
  iosZoomSnapBack: {
    type: 'spring' as const,
    stiffness: 420,
    damping: 34,
    mass: 0.8,
  },
  /** Bottom ActionSheet & keyboard toolbar reveal */
  actionSheet: {
    type: 'spring' as const,
    stiffness: 450,
    damping: 38,
    mass: 0.8,
  },
  /** Floating Liquid Glass dock show/hide */
  dock: {
    type: 'spring' as const,
    stiffness: 440,
    damping: 35,
    mass: 0.74,
  },
  /** AI composer pill growing into the 2-row card and back: quick, with a hint of overshoot. */
  composer: {
    type: 'spring' as const,
    stiffness: 460,
    damping: 34,
    mass: 0.82,
  },
  /** Collapsible tree & disclosure chevron */
  disclosure: {
    duration: 0.19,
    ease: NOTION_EASE,
  },
  /** Subtle directional tab content crossfade */
  tabSwitch: {
    duration: 0.18,
    ease: NOTION_EASE,
  },
} as const;
