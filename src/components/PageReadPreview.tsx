import React, { memo, useLayoutEffect, useRef } from 'react';
import type { Block } from '../types/workspace';
import { getPagePresentation } from '../lib/pagePresentation';

/** A lightweight first paint; recent pages reuse their exact, inert editor DOM. */
export const PageReadPreview = memo(function PageReadPreview({ pageId, blocks, onReady, onEdit }: {
  pageId: string;
  blocks: Block[];
  onReady: () => void;
  onEdit: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const snapshot = getPagePresentation(pageId, blocks);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    if (snapshot && Math.abs(el.clientWidth - snapshot.width) < 2) {
      el.replaceChildren(snapshot.node.cloneNode(true));
    }
    onReady();
  }, [snapshot, onReady]);

  const byId = new Map(blocks.map((block) => [block.id, block]));
  const visible = blocks.flatMap((block) => {
    let parent = block.parentBlockId;
    let depth = 0;
    const visited = new Set<string>();
    while (parent && !visited.has(parent) && depth < 16) {
      visited.add(parent);
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      if (ancestor.type === 'toggle' && ancestor.props.collapsed) return [];
      parent = ancestor.parentBlockId;
      depth++;
    }
    return [{ block, depth }];
  });
  return (
    <div className="notion-editor notion-read-preview" onClick={onEdit}>
      <div ref={host}>
        <div className="notion-preview-blocks" aria-label="页面正文预览">
          {visible.map(({ block, depth }) => {
            const text = block.content.replace(/\[\[[^|\]]+\|([^\]]+)\]\]/g, '$1').replace(/(\*\*|__|~~|`)/g, '');
            if (block.type === 'divider') return <hr key={block.id} />;
            if (block.type.startsWith('heading_')) return <div key={block.id} role="heading" aria-level={Number(block.type.at(-1))} className={`notion-preview-${block.type}`}>{text || '\u00a0'}</div>;
            if (block.type === 'table') return <table key={block.id}><tbody>{block.props.rows?.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table>;
            if (block.type === 'image') return <div key={block.id} className="notion-preview-media">{block.props.caption || block.props.fileName || '图片'}</div>;
            return <div key={block.id} style={depth ? { marginInlineStart: depth * 24 } : undefined} className={`notion-preview-${block.type}`}>{block.type === 'bullet_list' ? '• ' : block.type === 'todo' ? (block.props.checked ? '☑ ' : '☐ ') : ''}{text || '\u00a0'}</div>;
          })}
        </div>
      </div>
    </div>
  );
});
