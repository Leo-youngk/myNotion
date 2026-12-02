import React, { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { sanitizeHref } from '../lib/workspaceLogic';

interface MarkdownProps {
  text: string;
  className?: string;
  /** Called for [[pageId|Title]] workspace links. */
  onOpenPage?: (pageId: string) => void;
}

// Turn workspace mentions into regular links with a custom scheme the renderer understands.
function preprocess(text: string): string {
  return text.replace(/\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g, (_m, id: string, title: string) => `[📄 ${title}](#page:${id})`);
}

export const Markdown: React.FC<MarkdownProps> = memo(({ text, className, onOpenPage }) => (
  <div className={`notion-md ${className || ''}`}>
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => (url.startsWith('#page:') ? url : sanitizeHref(url) || '')}
      components={{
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
      }}
    >
      {preprocess(text)}
    </ReactMarkdown>
  </div>
));
Markdown.displayName = 'Markdown';
