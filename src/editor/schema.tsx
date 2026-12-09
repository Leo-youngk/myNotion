import React, { useEffect, useRef, useState } from 'react';
import { PageIcon } from '../components/PageIcon';
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs, defaultProps } from '@blocknote/core';
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import { requestOpenPage, useRegisteredPage } from './pagesRegistry';

const CALLOUT_ICONS = ['💡', '📌', '⚠️', '✅', '❗', '📝', '🔥', '⭐', '💬', '📎', 'ℹ️', '🧭'];

const CalloutIcon: React.FC<{ icon: string; onChange: (icon: string) => void; editable: boolean }> = ({
  icon,
  onChange,
  editable,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside, { capture: true });
    return () => document.removeEventListener('pointerdown', onOutside, { capture: true });
  }, [open]);

  return (
    <span ref={rootRef} className="notion-callout-icon" contentEditable={false}>
      <button
        type="button"
        aria-label="更换提示图标"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editable && setOpen((v) => !v)}
      >
        <PageIcon icon={icon || '💡'} size="1em" />
      </button>
      {open && (
        <span className="notion-callout-icon-grid" onMouseLeave={() => setOpen(false)}>
          {CALLOUT_ICONS.map((em) => (
            <button
              key={em}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onChange(em);
                setOpen(false);
              }}
            >
              {em}
            </button>
          ))}
        </span>
      )}
    </span>
  );
};

export const createCalloutBlock = createReactBlockSpec(
  {
    type: 'callout',
    propSchema: {
      textColor: defaultProps.textColor,
      backgroundColor: { default: 'gray' as const },
      icon: { default: '💡' },
    },
    content: 'inline',
  },
  {
    render: ({ block, editor, contentRef }) => (
      <div className="notion-callout" data-bg={block.props.backgroundColor}>
        <CalloutIcon
          icon={block.props.icon}
          editable={editor.isEditable}
          onChange={(icon) => editor.updateBlock(block, { props: { icon } })}
        />
        <div className="notion-callout-content" ref={contentRef} />
      </div>
    ),
  }
);

const SubpageRow: React.FC<{ targetPageId: string; fallbackTitle: string }> = ({ targetPageId, fallbackTitle }) => {
  const live = useRegisteredPage(targetPageId);
  const title = live?.title || fallbackTitle || '无标题';
  return (
    <button
      type="button"
      className="notion-subpage"
      contentEditable={false}
      onClick={() => targetPageId && requestOpenPage(targetPageId)}
    >
      <span className="notion-subpage-icon"><PageIcon icon={live?.icon} /></span>
      <span className="notion-subpage-title">{title}</span>
    </button>
  );
};

export const createSubpageBlock = createReactBlockSpec(
  {
    type: 'subpage',
    propSchema: {
      targetPageId: { default: '' },
      title: { default: '' },
    },
    content: 'none',
  },
  {
    render: ({ block }) => <SubpageRow targetPageId={block.props.targetPageId} fallbackTitle={block.props.title} />,
  }
);

const MentionChip: React.FC<{ pageId: string; title: string }> = ({ pageId, title }) => {
  const live = useRegisteredPage(pageId);
  return (
    <span
      className="notion-mention"
      role="link"
      tabIndex={-1}
      onClick={() => pageId && requestOpenPage(pageId)}
    >
      <span className="notion-mention-icon"><PageIcon icon={live?.icon} /></span>
      <span className="notion-mention-title">{live?.title || title || '无标题'}</span>
    </span>
  );
};

export const PageMention = createReactInlineContentSpec(
  {
    type: 'pageMention',
    propSchema: {
      pageId: { default: '' },
      title: { default: '' },
    },
    content: 'none',
  },
  {
    render: ({ inlineContent }) => (
      <MentionChip pageId={inlineContent.props.pageId} title={inlineContent.props.title} />
    ),
  }
);

/**
 * Stands in for a block this version cannot edit: a type added by a newer version. The original block
 * is kept untouched in `raw` and written back exactly as it was, so an older client never turns it
 * into a paragraph.
 */
export const createUnsupportedBlock = createReactBlockSpec(
  {
    type: 'unsupported',
    propSchema: {
      raw: { default: '' },
    },
    content: 'none',
  },
  {
    render: () => (
      <div
        className="notion-unsupported my-0.5 rounded-md border border-dashed border-black/15 px-3 py-2 text-[13px] text-[#9B9A97] dark:border-white/20"
        contentEditable={false}
      >
        此版本暂不支持显示这个内容块，内容已原样保留。
      </div>
    ),
  }
);

// Audio / video / page-break have no counterpart in the workspace data model.
const { audio: _audio, video: _video, ...supportedBlockSpecs } = defaultBlockSpecs;

export const notionSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...supportedBlockSpecs,
    callout: createCalloutBlock(),
    subpage: createSubpageBlock(),
    unsupported: createUnsupportedBlock(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention: PageMention,
  },
});

export type NotionSchema = typeof notionSchema;
export type NotionEditor = typeof notionSchema.BlockNoteEditor;
export type NotionBlock = typeof notionSchema.Block;
export type NotionPartialBlock = typeof notionSchema.PartialBlock;
