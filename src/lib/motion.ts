/**
 * Calibrated Notion iOS & Apple HIG 120Hz ProMotion spring presets.
 * Crisp departure, zero sluggish tail, critically damped for silky GPU-composited transitions.
 */

export const NOTION_EASE = [0.22, 1, 0.36, 1] as const;

export const NOTION_SPRINGS = {
  /** Dynamic top capsule & segmented pill transitions */
  capsule: {
    type: 'spring' as const,
    stiffness: 520,
    damping: 40,
    mass: 0.7,
  },
  /** iOS Navigation Stack horizontal push / pop for pages, threads, search, settings */
  iosPush: {
    type: 'spring' as const,
    stiffness: 490,
    damping: 43,
    mass: 0.76,
  },
  /** Interactive swipe-back settle spring */
  iosSnapBack: {
    type: 'spring' as const,
    stiffness: 520,
    damping: 40,
    mass: 0.72,
  },
  /** Full-screen iOS modal card expand/collapse */
  iosSheet: {
    type: 'spring' as const,
    stiffness: 450,
    damping: 38,
    mass: 0.78,
  },
  /** iOS 18+ zoom transition: AI card grows crisply out of / shrinks back into the dock pill */
  iosZoom: {
    type: 'spring' as const,
    stiffness: 430,
    damping: 37,
    mass: 0.76,
  },
  /** Zoom card springing back to full size after an aborted pull-down */
  iosZoomSnapBack: {
    type: 'spring' as const,
    stiffness: 480,
    damping: 36,
    mass: 0.74,
  },
  /** Bottom ActionSheet & keyboard toolbar reveal */
  actionSheet: {
    type: 'spring' as const,
    stiffness: 500,
    damping: 40,
    mass: 0.74,
  },
  /** Floating Liquid Glass dock show/hide */
  dock: {
    type: 'spring' as const,
    stiffness: 500,
    damping: 38,
    mass: 0.7,
  },
  /** AI composer pill growing into the 2-row card and back */
  composer: {
    type: 'spring' as const,
    stiffness: 500,
    damping: 36,
    mass: 0.76,
  },
  /** Collapsible tree & disclosure chevron */
  disclosure: {
    duration: 0.16,
    ease: NOTION_EASE,
  },
  /** Subtle directional tab content crossfade */
  tabSwitch: {
    duration: 0.15,
    ease: NOTION_EASE,
  },
} as const;
