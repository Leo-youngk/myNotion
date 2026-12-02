import React, { memo, useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { sanitizeHref } from '../lib/workspaceLogic';
import { splitMarkdownBlocks } from '../lib/markdownBlocks';

interface MarkdownProps {
  text: string;
  className?: string;
  /** Called for [[pageId|Title]] workspace links. */
  onOpenPage?: (pageId: string) => void;
}

const REMARK_PLUGINS = [remarkGfm];

// Turn workspace mentions into regular links with a custom scheme the renderer understands.
function preprocess(text: string): string {
  return text.replace(/\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g, (_m, id: string, title: string) => `[📄 ${title}](#page:${id})`);
}

function urlTransform(url: string): string {
  return url.startsWith('#page:') ? url : sanitizeHref(url) || '';
}

function useMarkdownComponents(onOpenPage?: (pageId: string) => void): Components {
  return useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        if (href?.startsWith('#page:')) {
          const id = href.slice(6);
          return (
            <a
              href={`/page/${encodeURIComponent(id)}`}
              className="notion-md-mention"
              onClick={(e) => {
                e.preventDefault();
                onOpenPage?.(id);
              }}
            >
              {children}
            </a>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        );
      },
      input: ({ checked }) => <input type="checkbox" checked={Boolean(checked)} readOnly />,
    }),
    [onOpenPage]
  );
}

/** Renders markdown nodes without a wrapper so chunks can share one `.notion-md` container. */
const MarkdownFragment = memo(function MarkdownFragment({
  text,
  onOpenPage,
}: {
  text: string;
  onOpenPage?: (pageId: string) => void;
}) {
  const components = useMarkdownComponents(onOpenPage);
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} urlTransform={urlTransform} components={components}>
      {preprocess(text)}
    </ReactMarkdown>
  );
});

export const Markdown: React.FC<MarkdownProps> = memo(({ text, className, onOpenPage }) => (
  <div className={`notion-md ${className || ''}`}>
    <MarkdownFragment text={text} onOpenPage={onOpenPage} />
  </div>
));
Markdown.displayName = 'Markdown';

/**
 * Markdown for a reply that is still streaming: finished chunks are memoized, so each token only
 * re-parses the last paragraph instead of the whole reply (O(n) per token → O(1)).
 */
export const StreamingMarkdown: React.FC<MarkdownProps> = memo(({ text, className, onOpenPage }) => {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  return (
    <div className={`notion-md ${className || ''}`}>
      {blocks.map((block, i) => (
        <MarkdownFragment key={i} text={block} onOpenPage={onOpenPage} />
      ))}
    </div>
  );
});
StreamingMarkdown.displayName = 'StreamingMarkdown';
