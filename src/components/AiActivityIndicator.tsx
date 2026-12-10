import React from 'react';

/** The waiting flow's three breathing dots for list rows (a conversation running in the background). Fixed footprint. */
export function AiActivityIndicator({ compact = false, label = 'AI 正在回复' }: { compact?: boolean; label?: string }) {
  return <span role="status" aria-label={label} data-ai-activity className={`ai-flow-dots ${compact ? 'ai-flow-dots-compact' : ''}`}>
    <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
  </span>;
}
