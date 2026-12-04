import React from 'react';
import { AGENT_EMOJI_CHOICES } from '../lib/emojiChoices';
import { NOTION_AI_ICON } from '../lib/agentIcon';
import { ActionSheet } from './ActionSheet';
import { NotionAiAvatar } from './NotionIcons';

interface DesktopAgentIconPickerProps {
  open: boolean;
  currentIcon?: string;
  onClose: () => void;
  onSelect: (icon: string) => void;
}

export function DesktopAgentIconPicker({ open, currentIcon, onClose, onSelect }: DesktopAgentIconPickerProps) {
  return (
    <ActionSheet open={open} title="更换头像" subtitle="只在电脑端使用；点一个即可保存" onClose={onClose}>
      <div className="p-2">
        <div className="grid grid-cols-6 gap-1.5">
          <button
            type="button"
            onClick={() => onSelect(NOTION_AI_ICON)}
            title="默认 AI 头像"
            aria-label="使用默认 AI 头像"
            className={`h-11 rounded-lg flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.08] ${
              currentIcon === NOTION_AI_ICON ? 'ring-2 ring-[#2383E2] bg-black/[0.04] dark:bg-white/[0.06]' : ''
            }`}
          >
            <NotionAiAvatar size={24} />
          </button>
          {AGENT_EMOJI_CHOICES.map((em) => (
            <button
              key={em}
              type="button"
              onClick={() => onSelect(em)}
              aria-label={`使用 ${em} 作为头像`}
              className={`h-11 rounded-lg text-[22px] flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.08] ${
                currentIcon === em ? 'ring-2 ring-[#2383E2] bg-black/[0.04] dark:bg-white/[0.06]' : ''
              }`}
            >
              {em}
            </button>
          ))}
        </div>
        <input
          type="text"
          defaultValue={currentIcon === NOTION_AI_ICON ? '' : currentIcon || ''}
          key={currentIcon || ''}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            const value = (e.currentTarget.value || '').trim();
            if (value) onSelect(value);
          }}
          placeholder="或粘贴一个 emoji 后按 Enter"
          aria-label="自定义 AI 助手头像"
          className="mt-2 w-full h-10 px-3 rounded-lg bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] text-[13.5px]"
        />
      </div>
    </ActionSheet>
  );
}
