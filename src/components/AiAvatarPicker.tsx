import React, { useState } from 'react';
import { Check } from 'lucide-react';
import {
  AI_AVATAR_CATALOG,
  getAiAvatarMeta,
  type AiAvatarId,
} from '../lib/aiAvatar';
import { AiCompanionAvatar, type NotionAiMood } from './AiAvatars';
import { ActionSheet } from './ActionSheet';

const MOOD_OPTIONS: readonly { id: NotionAiMood; label: string }[] = [
  { id: 'idle', label: '待机' },
  { id: 'thinking', label: '思考' },
  { id: 'searching', label: '检索' },
  { id: 'writing', label: '写作' },
];

export const AiAvatarGrid: React.FC<{
  value: AiAvatarId;
  mood?: NotionAiMood;
  avatarSize?: number;
  onSelect: (id: AiAvatarId) => void;
}> = ({ value, mood = 'idle', avatarSize = 56, onSelect }) => {
  return (
    <div
      role="radiogroup"
      aria-label="选择 AI 助手头像"
      className="grid grid-cols-3 gap-2.5"
    >
      {AI_AVATAR_CATALOG.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={`${item.name}（${item.tagline}）`}
            onClick={() => onSelect(item.id)}
            className={`notion-press relative flex flex-col items-center justify-center gap-1.5 py-3 px-2 rounded-2xl border transition-all min-h-[104px] focus-visible:outline-2 focus-visible:outline-[#2383E2] ${
              selected
                ? 'bg-[#2383E2]/[0.07] dark:bg-[#2383E2]/[0.16] border-[#2383E2] shadow-[0_2px_10px_rgba(35,131,226,0.12)]'
                : 'bg-[#FFFFFF] dark:bg-[#252523] border-black/[0.07] dark:border-white/[0.08] hover:bg-[#F7F6F3] dark:hover:bg-[#2C2C2A]'
            }`}
          >
            {selected && (
              <span
                aria-hidden="true"
                className="absolute top-2 right-2 w-[18px] h-[18px] rounded-full bg-[#2383E2] text-white flex items-center justify-center"
              >
                <Check className="w-3 h-3" strokeWidth={3} />
              </span>
            )}
            <AiCompanionAvatar
              avatar={item.id}
              size={avatarSize}
              mood={selected ? mood : 'idle'}
              interactive
            />
            <span
              className={`text-[13px] font-medium leading-tight whitespace-nowrap ${
                selected
                  ? 'text-[#2383E2] dark:text-[#63A9E8]'
                  : 'text-[#191919] dark:text-[#EBEBEB]'
              }`}
            >
              {item.name}
            </span>
          </button>
        );
      })}
    </div>
  );
};

export const AiAvatarShowcase: React.FC<{
  value: AiAvatarId;
  onSelect: (id: AiAvatarId) => void;
  compact?: boolean;
}> = ({ value, onSelect, compact = false }) => {
  const [previewMood, setPreviewMood] = useState<NotionAiMood>('idle');
  const current = getAiAvatarMeta(value);

  return (
    <div className="space-y-4">
      {/* Live animated preview stage with interactive mood toggle */}
      <div
        className={`rounded-2xl bg-[#FFFFFF] dark:bg-[#242422] border border-black/[0.06] dark:border-white/[0.08] flex flex-col items-center text-center ${
          compact ? 'px-4 py-4' : 'px-5 py-5'
        }`}
      >
        <div className="mb-2.5 flex items-center justify-center">
          <AiCompanionAvatar
            avatar={value}
            size={compact ? 68 : 80}
            mood={previewMood}
            interactive
          />
        </div>
        <div className="text-[16px] font-semibold text-[#191919] dark:text-[#EBEBEB] leading-tight">
          {current.name}
        </div>
        <div className="mt-1 text-[13px] text-[#787774] dark:text-[#9B9A97]">
          {current.tagline}
        </div>

        {/* Interactive segmented mood preview controls */}
        <div
          role="group"
          aria-label="预览动效状态"
          className="mt-3.5 inline-flex items-center gap-1 p-1 rounded-xl bg-[#F3F2EE] dark:bg-[#1B1B1A]"
        >
          {MOOD_OPTIONS.map((opt) => {
            const active = previewMood === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setPreviewMood(opt.id)}
                className={`h-8 px-3 rounded-lg text-[12.5px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-white dark:bg-[#2F2F2C] text-[#191919] dark:text-[#EBEBEB] shadow-xs'
                    : 'text-[#787774] dark:text-[#9B9A97] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 3x3 companion grid */}
      <AiAvatarGrid
        value={value}
        mood={previewMood}
        avatarSize={compact ? 50 : 56}
        onSelect={onSelect}
      />
    </div>
  );
};

export const AiAvatarPickerSheet: React.FC<{
  open: boolean;
  value: AiAvatarId;
  onSelect: (id: AiAvatarId) => void;
  onClose: () => void;
}> = ({ open, value, onSelect, onClose }) => (
  <ActionSheet
    open={open}
    title="AI 助手头像"
    subtitle="选择后全应用同步生效，支持实时动效"
    onClose={onClose}
  >
    <div className="px-1.5 pb-2">
      <AiAvatarShowcase value={value} onSelect={onSelect} compact />
    </div>
  </ActionSheet>
);
