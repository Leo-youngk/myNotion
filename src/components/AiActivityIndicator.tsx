import React from 'react';

/** A fixed footprint: CSS transforms animate without changing the surrounding layout. */
export function AiActivityIndicator({ compact = false, label = 'AI 正在回复' }: { compact?: boolean; label?: string }) {
  return <span role="status" aria-label={label} data-ai-activity className={`notion-ai-activity ${compact ? 'notion-ai-activity-compact' : ''}`}>
    <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
  </span>;
}
