import React from 'react';

export function ClaudeMark({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M12 2.25v5.2m0 9.1v5.2M2.25 12h5.2m9.1 0h5.2M5.1 5.1l3.68 3.68m6.44 6.44 3.68 3.68M18.9 5.1l-3.68 3.68m-6.44 6.44L5.1 18.9"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.1" fill="currentColor" />
    </svg>
  );
}

export function getTimeGreeting(date = new Date()): string {
  const hour = date.getHours();
  if (hour < 6) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}
