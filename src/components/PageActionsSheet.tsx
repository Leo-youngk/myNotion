import React, { useEffect, useState } from 'react';
import { FilePlus2, FolderInput, Star, Trash2 } from 'lucide-react';
import type { Page } from '../types/workspace';
import { wouldCreateCycle } from '../lib/workspaceLogic';
import { ActionSheet } from './ActionSheet';
import { PageIcon } from './PageIcon';

const rowClass = 'w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors';

/** Long-press actions for a page in a list: the entry points the old Home tree offered. */
export function PageActionsSheet({ page, pages, onClose, onToggleFavorite, onCreateSubpage, onMove, onTrash }: {
  page: Page | null;
  pages: Page[];
  onClose: () => void;
  onToggleFavorite: (page: Page) => void;
  onCreateSubpage: (page: Page) => void;
  onMove: (page: Page, parentId: string | null) => void;
  onTrash: (page: Page) => void;
}) {
  const [moving, setMoving] = useState(false);
  useEffect(() => { if (!page) setMoving(false); }, [page]);
  const close = () => { setMoving(false); onClose(); };
  return (
    <>
      <ActionSheet open={Boolean(page) && !moving} title={page?.title || '无标题'} onClose={close}>
        {page && (
          <div className="space-y-0.5 px-1 pb-1">
            <button type="button" className={rowClass} onClick={() => { onToggleFavorite(page); close(); }}>
              <Star className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>{page.favorite ? '取消收藏' : '收藏'}</span>
            </button>
            <button type="button" className={rowClass} onClick={() => { close(); onCreateSubpage(page); }}>
              <FilePlus2 className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>新建子页面</span>
            </button>
            <button type="button" className={rowClass} onClick={() => setMoving(true)}>
              <FolderInput className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>移动到…</span>
            </button>
            <div className="my-1.5 border-t border-[var(--border-hairline)]" />
            <button type="button" className={rowClass + ' !text-red-500'} onClick={() => { close(); onTrash(page); }}>
              <Trash2 className="w-[18px] h-[18px]" />
              <span>移入回收站</span>
            </button>
          </div>
        )}
      </ActionSheet>
      <ActionSheet open={Boolean(page) && moving} title="移动页面到" onClose={close}>
        {page && (
          <div className="space-y-0.5 px-1 pb-2">
            {page.parentId && (
              <button type="button" className={rowClass} onClick={() => { onMove(page, null); close(); }}>
                <span className="w-4 text-center">📁</span>
                <span>私人根目录</span>
              </button>
            )}
            {pages
              .filter((candidate) => !candidate.deletedAt && candidate.id !== page.id && candidate.id !== page.parentId
                && !wouldCreateCycle(pages, page.id, candidate.id))
              .map((candidate) => (
                <button key={candidate.id} type="button" className={rowClass} onClick={() => { onMove(page, candidate.id); close(); }}>
                  <PageIcon icon={candidate.icon} />
                  <span className="truncate">{candidate.title || '无标题'}</span>
                </button>
              ))}
          </div>
        )}
      </ActionSheet>
    </>
  );
}
