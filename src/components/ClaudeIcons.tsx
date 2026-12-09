import React from 'react';

/** Exact 2-line staggered Claude iOS drawer icon (longer top bar, shorter bottom bar) */
export function ClaudeMenuIcon({ className = 'w-[18px] h-[18px]' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M4.5 8.5H19.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M4.5 15.5H13.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

/** Exact Claude iOS top-right Ghost icon (toggles read-only / no-edit mode) */
export function ClaudeGhostIcon({ className = 'w-[19px] h-[19px]' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M12 3.5C7.86 3.5 4.5 6.86 4.5 11V19.2C4.5 19.86 5.26 20.23 5.78 19.82L7.7 18.32C8.08 18.02 8.62 18.02 9 18.32L11.35 20.15C11.73 20.45 12.27 20.45 12.65 20.15L15 18.32C15.38 18.02 15.92 18.02 16.3 18.32L18.22 19.82C18.74 20.23 19.5 19.86 19.5 19.2V11C19.5 6.86 16.14 3.5 12 3.5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <circle cx="9.6" cy="11.2" r="1.15" fill="currentColor" />
      <circle cx="14.4" cy="11.2" r="1.15" fill="currentColor" />
    </svg>
  );
}

/** Tab 1: Dual overlapping speech bubbles (Claude Chats icon) */
export function ClaudeTabChatsIcon({ active, className = 'w-[22px] h-[22px]' }: { active?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M9.8 4.8C6.04 4.8 3 7.42 3 10.65C3 12.15 3.66 13.52 4.75 14.55L4.1 17.55L7.15 16.2C7.98 16.4 8.87 16.5 9.8 16.5C13.56 16.5 16.6 13.88 16.6 10.65C16.6 7.42 13.56 4.8 9.8 4.8Z"
        fill={active ? 'currentColor' : 'currentColor'}
        opacity={active ? 1 : 0.72}
      />
      <path
        d="M16.9 10.6C19.25 11.12 21 12.92 21 15.05C21 16.15 20.52 17.15 19.72 17.92L20.15 20L17.95 19.05C17.32 19.22 16.64 19.3 15.92 19.3C13.68 19.3 11.78 18.2 11.08 16.65"
        fill={active ? 'currentColor' : 'currentColor'}
        opacity={active ? 0.92 : 0.55}
      />
    </svg>
  );
}

/** Tab 2: Stacked tray/folder box (Claude Projects icon) */
export function ClaudeTabProjectsIcon({ active, className = 'w-[21px] h-[21px]' }: { active?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M8.5 5.2H15.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" opacity={active ? 1 : 0.75} />
      <path d="M6.5 8.5H17.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" opacity={active ? 1 : 0.75} />
      <rect
        x="4.5"
        y="11.5"
        width="15"
        height="8.5"
        rx="2.3"
        fill="currentColor"
        opacity={active ? 1 : 0.72}
      />
    </svg>
  );
}

/** Tab 3: Code/Rule badge `< >` icon (Claude 3rd tab) */
export function ClaudeTabRulesIcon({ active, className = 'w-[21px] h-[21px]' }: { active?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect
        x="3.5"
        y="5.5"
        width="17"
        height="13"
        rx="3.2"
        fill="currentColor"
        opacity={active ? 1 : 0.72}
      />
      <path
        d="M9.8 9.8L7.5 12L9.8 14.2M14.2 9.8L16.5 12L14.2 14.2"
        stroke="var(--surface-canvas)"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Tab 4: Overlapping pages/cards (Claude Artifacts / Notes icon) */
export function ClaudeTabNotesIcon({ active, className = 'w-[21px] h-[21px]' }: { active?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect
        x="9.5"
        y="4.5"
        width="10.2"
        height="12.6"
        rx="2.2"
        fill="currentColor"
        opacity={active ? 0.45 : 0.35}
      />
      <rect
        x="4.5"
        y="7.2"
        width="10.6"
        height="12.6"
        rx="2.3"
        fill="currentColor"
        opacity={active ? 1 : 0.72}
      />
    </svg>
  );
}

/** Paired filter bars icon used inside top-right capsule [🔍 ≡] */
export function ClaudeFilterIcon({ className = 'w-[17px] h-[17px]' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M4.5 7H19.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M7.5 12H16.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M10.5 17H13.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/** Clean instructions icon matching Claude's Project `指令` card */
export function ClaudeInstructionsIcon({ className = 'w-[22px] h-[22px]' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M9.5 6V18" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M7.5 6H11.5M7.5 18H11.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M6.5 9.2H5.5C4.4 9.2 3.5 10.1 3.5 11.2V12.8C3.5 13.9 4.4 14.8 5.5 14.8H6.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M12.5 9.2H17.5C18.6 9.2 19.5 10.1 19.5 11.2V12.8C19.5 13.9 18.6 14.8 17.5 14.8H12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}
