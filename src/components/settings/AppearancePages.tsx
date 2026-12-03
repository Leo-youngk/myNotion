import React from 'react';
import type { AiAvatarId, ThemePreference } from '../../types/workspace';
import {
  FONT_SIZE_PRESETS,
  getFontFamilyPreset,
  NATIVE_IOS_FONTS,
  type FontFamilyId,
  type FontSizeId,
} from '../../lib/typography';
import { AiAvatarShowcase } from '../AiAvatarPicker';
import { SettingsGroup, SettingsPage, SettingsRow } from './ui';

export const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

export const themeLabel = (theme: ThemePreference) => THEME_OPTIONS.find((o) => o.value === theme)?.label || '跟随系统';

export const ThemePage: React.FC<{
  theme: ThemePreference;
  onBack: () => void;
  onChange: (theme: ThemePreference) => void;
}> = ({ theme, onBack, onChange }) => (
  <SettingsPage title="主题" backLabel="设置" onBack={onBack}>
    <SettingsGroup footer="“跟随系统”会随 iPhone 的浅色 / 深色设置自动切换。">
      {THEME_OPTIONS.map((option) => (
        <SettingsRow
          key={option.value}
          label={option.label}
          checked={theme === option.value}
          role="radio"
          ariaChecked={theme === option.value}
          onClick={() => onChange(option.value)}
        />
      ))}
    </SettingsGroup>
  </SettingsPage>
);

const SamplePreview: React.FC<{ fontStack?: string }> = ({ fontStack }) => (
  <div className="px-4 py-3.5" style={fontStack ? { fontFamily: fontStack } : undefined}>
    <div
      className="font-semibold leading-[1.3] text-[#191919] dark:text-[#EBEBEB]"
      style={{ fontSize: 'calc(20px * var(--font-scale, 1))' }}
    >
      周末读书笔记
    </div>
    <p
      className="mt-1.5 leading-[1.6] text-[#3A3A3C] dark:text-[#D1D1D6]"
      style={{ fontSize: 'calc(16px * var(--font-scale, 1))' }}
    >
      先把想到的写下来，再慢慢整理。The quick brown fox jumps over the lazy dog.
    </p>
  </div>
);

export const FontPage: React.FC<{
  value: FontFamilyId;
  onBack: () => void;
  onChange: (font: FontFamilyId) => void;
}> = ({ value, onBack, onChange }) => (
  <SettingsPage title="字体" backLabel="设置" onBack={onBack}>
    <SettingsGroup>
      {NATIVE_IOS_FONTS.map((font) => (
        <SettingsRow
          key={font.id}
          label={font.label}
          labelStyle={{ fontFamily: font.cssStack }}
          checked={value === font.id}
          role="radio"
          ariaChecked={value === font.id}
          onClick={() => onChange(font.id)}
        />
      ))}
    </SettingsGroup>
    <SettingsGroup header="预览" footer="字体只改变笔记和界面的显示，不影响导出的内容。">
      <SamplePreview key="preview" fontStack={getFontFamilyPreset(value).cssStack} />
    </SettingsGroup>
  </SettingsPage>
);

export const FontSizePage: React.FC<{
  value: FontSizeId;
  onBack: () => void;
  onChange: (size: FontSizeId) => void;
}> = ({ value, onBack, onChange }) => (
  <SettingsPage title="字号" backLabel="设置" onBack={onBack}>
    <SettingsGroup>
      {FONT_SIZE_PRESETS.map((preset) => (
        <SettingsRow
          key={preset.id}
          label={preset.label}
          checked={value === preset.id}
          role="radio"
          ariaChecked={value === preset.id}
          onClick={() => onChange(preset.id)}
        />
      ))}
    </SettingsGroup>
    <SettingsGroup header="预览">
      <SamplePreview key="preview" />
    </SettingsGroup>
  </SettingsPage>
);

export const AiAvatarPage: React.FC<{
  value: AiAvatarId;
  onBack: () => void;
  onChange: (avatar: AiAvatarId) => void;
}> = ({ value, onBack, onChange }) => (
  <SettingsPage title="AI 助手头像" backLabel="设置" onBack={onBack}>
    <div className="mb-6">
      <AiAvatarShowcase value={value} onSelect={onChange} />
      <p className="mt-2.5 px-3 text-[12.5px] leading-[1.45] text-[#787774] dark:text-[#8E8C87]">
        选择后会自动同步到底部栏、对话窗口、页内写作助手和所有使用默认形象的 AI 助手，并在待机、思考、检索与写作时呈现对应动效。
      </p>
    </div>
  </SettingsPage>
);
