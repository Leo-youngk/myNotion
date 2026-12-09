import React, { useState } from 'react';
import { PageIcon } from '../PageIcon';
import { FileWarning, Trash2 } from 'lucide-react';
import type { Page } from '../../types/workspace';
import type { LocalDraft } from '../../lib/offlineSync';
import { friendlyTime } from '../../lib/friendlyTime';
import { displayTitle } from '../../lib/pageTitle';
import { RowPillButton, SettingsEmpty, SettingsGroup, SettingsPage, SettingsRow } from './ui';

// ---------------------------------------------------------------------------------------------
// 回收站
// ---------------------------------------------------------------------------------------------

export const TrashPage: React.FC<{
  pages: Page[];
  onBack: () => void;
  onRestore: (pageId: string) => void;
  onDelete: (pageId: string) => void;
  onEmpty: () => Promise<void>;
}> = ({ pages, onBack, onRestore, onDelete, onEmpty }) => {
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [emptying, setEmptying] = useState(false);

  if (pages.length === 0) {
    return (
      <SettingsPage title="回收站" backLabel="设置" onBack={onBack}>
        <SettingsEmpty icon={<Trash2 className="w-10 h-10" strokeWidth={1.5} />} title="回收站是空的">
          删除的页面会先放在这里，可以随时恢复。
        </SettingsEmpty>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title="回收站" backLabel="设置" onBack={onBack}>
      <SettingsGroup
        inset="icon"
        footer="页面会一直留在回收站，直到你彻底删除。"
      >
        {pages.map((page) => {
          const title = displayTitle(page.title);
          const confirming = confirmId === page.id;
          return (
            <SettingsRow
              key={page.id}
              icon={<PageIcon icon={page.icon} size={20} />}
              label={title}
              sublabel={page.deletedAt ? '删除于 ' + friendlyTime(page.deletedAt) : undefined}
              trailing={
                <span className="shrink-0 flex items-center gap-1.5">
                  {confirming ? (
                    <>
                      <RowPillButton tone="neutral" onClick={() => setConfirmId(null)}>
                        取消
                      </RowPillButton>
                      <RowPillButton
                        tone="destructive"
                        ariaLabel={`确认彻底删除 ${title}`}
                        onClick={() => {
                          setConfirmId(null);
                          onDelete(page.id);
                        }}
                      >
                        彻底删除
                      </RowPillButton>
                    </>
                  ) : (
                    <>
                      <RowPillButton ariaLabel={`恢复页面 ${title}`} onClick={() => onRestore(page.id)}>
                        恢复
                      </RowPillButton>
                      <button
                        type="button"
                        onClick={() => setConfirmId(page.id)}
                        aria-label={`彻底删除页面 ${title}`}
                        className="notion-press shrink-0 w-[30px] h-[30px] rounded-full flex items-center justify-center text-[#E5372B] dark:text-[#FF5A4F] active:bg-[#FF3B30]/10"
                      >
                        <Trash2 className="w-[17px] h-[17px]" />
                      </button>
                    </>
                  )}
                </span>
              }
            />
          );
        })}
      </SettingsGroup>

      <SettingsGroup footer={confirmEmpty ? `再次轻点会永久删除这 ${pages.length} 个页面，无法恢复。` : undefined}>
        <SettingsRow
          label={emptying ? '正在清空…' : confirmEmpty ? `确认清空（${pages.length} 个页面）` : '清空回收站'}
          tone="destructive"
          center
          disabled={emptying}
          onClick={async () => {
            if (!confirmEmpty) {
              setConfirmEmpty(true);
              return;
            }
            setEmptying(true);
            try {
              await onEmpty();
              setConfirmEmpty(false);
            } finally {
              setEmptying(false);
            }
          }}
        />
      </SettingsGroup>
    </SettingsPage>
  );
};

// ---------------------------------------------------------------------------------------------
// 未同步的草稿
// ---------------------------------------------------------------------------------------------

export const DraftsPage: React.FC<{
  drafts: { draft: LocalDraft; reason: string }[];
  onBack: () => void;
  onExport: (draft: LocalDraft) => void;
}> = ({ drafts, onBack, onExport }) => (
  <SettingsPage title="未同步的草稿" backLabel="设置" onBack={onBack}>
    {drafts.length === 0 ? (
      <SettingsEmpty icon={<FileWarning className="w-10 h-10" strokeWidth={1.5} />} title="没有未同步的草稿" />
    ) : (
      <SettingsGroup footer="这些内容只保存在这台设备上，没能同步到服务器。导出为 Markdown 文件就不会丢失。">
        {drafts.map(({ draft, reason }) => (
          <SettingsRow
            key={draft.draftId}
            label={displayTitle(draft.title)}
            sublabel={reason === 'missing' ? '原页面已被删除' : reason === 'rejected' ? '服务器拒绝了这次保存' : '和服务器上的版本有冲突'}
            trailing={
              <RowPillButton ariaLabel={`导出草稿 ${displayTitle(draft.title)}`} onClick={() => onExport(draft)}>
                导出
              </RowPillButton>
            }
          />
        ))}
      </SettingsGroup>
    )}
  </SettingsPage>
);
