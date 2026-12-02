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
