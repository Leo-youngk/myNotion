import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  Download,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Share,
  Smartphone,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  ImportPreviewItem,
  Page,
  ProviderMetadata,
  ThemePreference,
} from '../types/workspace';
import { recoverableDrafts } from '../lib/offlineSync';
import { blocksToMarkdown } from '../lib/workspaceLogic';
import { api } from '../lib/api';
import { usePWAInstall } from '../hooks/usePWAInstall';
import {
  FONT_SIZE_PRESETS,
  getFontSizePreset,
  loadTypographyPreferences,
  NATIVE_IOS_FONTS,
  saveTypographyPreferences,
  type FontFamilyId,
  type FontSizeId,
} from '../lib/typography';
import { ActionSheet } from './ActionSheet';
import { NotionGlassSegmented } from './liquid-glass';

interface SettingsViewProps {
  theme: ThemePreference;
  defaultModelRef: string;
  fastModelRef: string;
  providers: ProviderMetadata[];
  trashedPages: Page[];
  onClose: () => void;
  openTrash?: boolean;
  onTrashHandled?: () => void;
  onLogout: () => Promise<void>;
  onProvidersChanged: (providers: ProviderMetadata[]) => void;
  onChangeTheme: (theme: ThemePreference) => void;
  onChangeDefaultModel: (modelRef: string) => void;
  onChangeFastModel: (modelRef: string) => void;
  onRestorePage: (pageId: string) => void;
  onPermanentDeletePage: (pageId: string) => void;
  onImportCommitted: () => void;
  onNotify: (msg: string) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  theme,
  defaultModelRef,
  fastModelRef,
  providers,
  trashedPages,
  onClose,
  openTrash,
  onTrashHandled,
  onLogout,
  onProvidersChanged,
  onChangeTheme,
  onChangeDefaultModel,
  onChangeFastModel,
  onRestorePage,
  onPermanentDeletePage,
  onImportCommitted,
  onNotify,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [typography, setTypography] = useState(() => loadTypographyPreferences());
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  const handleChangeFontFamily = (fontFamily: FontFamilyId) => {
    setTypography((prev) => {
      const next = { ...prev, fontFamily };
      saveTypographyPreferences(next);
      return next;
    });
  };

  const handleChangeFontSize = (fontSize: FontSizeId) => {
    setTypography((prev) => {
      const next = { ...prev, fontSize };
      saveTypographyPreferences(next);
      return next;
    });
  };
  const [providerEdit, setProviderEdit] = useState<ProviderMetadata | null>(null);
  const [providerEndpoint, setProviderEndpoint] = useState('');
  const [providerKey, setProviderKey] = useState('');
  const [providerModels, setProviderModels] = useState('');
  const [savingProvider, setSavingProvider] = useState(false);
  const [providerError, setProviderError] = useState('');
  const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof recoverableDrafts>>>([]);
  const [backup, setBackup] = useState<File | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const trashSection = useRef<HTMLElement | null>(null);
  const backupInput = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!openTrash) return;
    trashSection.current?.scrollIntoView({ block: 'start' });
    onTrashHandled?.();
  }, [openTrash, onTrashHandled]);
  useEffect(() => { void recoverableDrafts().then(setRecovery).catch(() => {}); }, [trashedPages]);

  const openProvider = (provider: ProviderMetadata) => {
    setProviderEdit(provider);
    setProviderEndpoint(provider.baseUrlDisplay.startsWith('https://') ? provider.baseUrlDisplay : '');
    setProviderKey('');
    setProviderModels(provider.models.map((model) => model.modelName).join('\n'));
    setProviderError('');
  };

  const saveProvider = async (discover: boolean) => {
    if (!providerEdit) return;
    setSavingProvider(true);
    setProviderError('');
    try {
      const payload = {
        endpoint: providerEndpoint.trim(), apiKey: providerKey,
        models: providerModels.split(/[\n,]+/).map((model) => model.trim()).filter(Boolean),
      };
      const saved = await api.saveProvider(providerEdit.id, payload);
      onProvidersChanged(saved.providers);
      setProviderKey('');
      if (discover) {
        const { models } = await api.discoverModels(providerEdit.id);
        if (!models.length) throw new Error('服务商没有返回模型列表，可以手动填写模型 ID');
        setProviderModels(models.join('\n'));
        const discovered = await api.saveProvider(providerEdit.id, { models });
        onProvidersChanged(discovered.providers);
        onNotify('已获取 ' + models.length + ' 个模型');
      } else {
        setProviderEdit(null);
        onNotify('已保存服务商配置');
      }
    } catch (error) { setProviderError(error instanceof Error ? error.message : '保存失败'); }
    finally { setSavingProvider(false); }
  };

  const restoreBackup = async () => {
    if (!backup || backupBusy) return;
    setBackupBusy(true);
    try {
      if (backup.size > 35_000_000) throw new Error('单次备份恢复上限为 35 MB');
      const body = await backup.text();
      await api.restoreBackup(body);
      onImportCommitted();
      setBackup(null);
      onNotify('已恢复工作区备份');
    } catch (error) { onNotify(error instanceof Error ? error.message : '恢复失败'); }
    finally { setBackupBusy(false); }
  };

  // Provider test states
  const [testingProto, setTestingProto] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; latencyMs: number; message: string }>
  >({});

  // Import preview
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreviewItem[] | null>(null);
  const [importing, setImporting] = useState(false);

  // Two-step confirmation for permanent delete
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handleTestProvider = async (protocol: string) => {
    setTestingProto(protocol);
    try {
      const res = await api.testProvider(protocol, defaultModelRef.startsWith(protocol + ':') ? defaultModelRef : undefined);
      setTestResults((prev) => ({ ...prev, [protocol]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [protocol]: {
          ok: false,
          latencyMs: 0,
          message: err instanceof Error ? err.message : '测试失败',
        },
      }));
    } finally {
      setTestingProto(null);
    }
  };

  const handleSelectImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    try {
      const files: { name: string; content: string }[] = [];
      for (const file of Array.from(fileList).slice(0, 20)) {
        const content = await file.text();
        files.push({ name: file.name, content });
      }
      const res = await api.previewImport(files);
      setImportPreview(res.items);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '解析导入文件失败');
    }
  };

  const handleCommitImport = async () => {
    if (!importPreview || importPreview.length === 0) return;
    setImporting(true);
    try {
      const res = await api.commitImport(importPreview, null);
      setImportPreview(null);
      onImportCommitted();
      onNotify(`已导入 ${res.created.length} 个页面至私人目录`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '导入失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="relative min-h-0 flex-1 flex flex-col h-full bg-[#FFFFFF] dark:bg-[#191919] text-[#191919] dark:text-[#EBEBEB]">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".md,.markdown,.txt,.html"
        className="hidden"
        onChange={(e) => {
          void handleSelectImportFiles(e.target.files);
          e.target.value = '';
        }}
      />

      <input ref={backupInput} type="file" accept=".json,application/json" hidden onChange={(event) => {
        setBackup(event.target.files?.[0] ?? null);
        event.target.value = '';
      }} />

      {/* Header */}
      <header
        data-ui-header
        className="shrink-0 px-3.5 sm:px-5 pb-2.5 flex items-center justify-between border-b border-black/[0.06] dark:border-white/[0.07]"
        style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="返回"
          className="notion-press h-10 px-1.5 -ml-1.5 rounded-xl flex items-center gap-0.5 text-[#787774] dark:text-[#ABA9A4] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
        >
          <ChevronLeft className="w-[21px] h-[21px]" strokeWidth={1.95} />
          <span className="text-[16px] font-semibold text-[#191919] dark:text-[#EBEBEB]">设置</span>
        </button>
      </header>

      {/* Scrollable Settings Sections */}
      <main
        className="notion-scroll flex-1 px-4 sm:px-6 pt-5"
        style={{ paddingBottom: 'calc(var(--safe-bottom) + 32px)' }}
      >
        <div className="max-w-[640px] mx-auto space-y-7 pb-8">
          {/* 1. Theme & Appearance — Sliding Liquid Glass Droplet Lens */}
          <section aria-label="外观与主题">
            <h2 className="text-[13.5px] font-medium text-[#787774] dark:text-[#8E8C87] mb-2.5 px-1">
              外观与主题
            </h2>
            <NotionGlassSegmented<ThemePreference>
              ariaLabel="外观与主题"
              value={theme}
              onChange={onChangeTheme}
              options={[
                { value: 'system', label: '跟随系统', icon: <Monitor className="w-4 h-4" /> },
                { value: 'dark', label: '深色模式', icon: <Moon className="w-4 h-4" /> },
                { value: 'light', label: '浅色模式', icon: <Sun className="w-4 h-4" /> },
              ]}
            />
          </section>

          {/* 1.5. Native iPhone Typography & Font Size */}
          <section aria-label="字体与字号">
            <div className="flex items-baseline justify-between mb-2.5 px-1">
              <h2 className="text-[13.5px] font-medium text-[#787774] dark:text-[#8E8C87]">
                字体与字号
              </h2>
              <span className="text-[12px] text-[#9B9A97] dark:text-[#7F7E7A] tabular-nums">
                iPhone 原生字体 · {getFontSizePreset(typography.fontSize).hint}
              </span>
            </div>

            <div className="rounded-2xl border border-black/[0.07] dark:border-white/[0.08] bg-[#F7F6F4]/75 dark:bg-[#222220] p-3.5 space-y-4">
              {/* Live Typography Preview */}
              <div className="rounded-xl bg-[#FFFFFF] dark:bg-[#191919] border border-black/[0.055] dark:border-white/[0.065] px-3.5 py-3">
                <div
                  className="font-semibold text-[#191919] dark:text-[#EBEBEB] leading-[1.35] mb-1"
                  style={{ fontSize: 'calc(18px * var(--font-scale, 1))' }}
                >
                  我的知识工作台 · Notion
                </div>
                <p
                  className="text-[#4A4945] dark:text-[#C7C6C2] leading-[1.55]"
                  style={{ fontSize: 'calc(15px * var(--font-scale, 1))' }}
                >
                  记录灵感、整理思路与高效协作，支持实时预览 120Hz 排版质感。
                </p>
              </div>

              {/* Native iOS Font Picker */}
              <div>
                <div className="text-[12.5px] font-medium text-[#787774] dark:text-[#9B9A97] mb-2 px-0.5">
                  字体风格
                </div>
                <div
                  role="radiogroup"
                  aria-label="字体风格"
                  className="grid grid-cols-2 sm:grid-cols-5 gap-2"
                >
                  {NATIVE_IOS_FONTS.map((font, index) => {
                    const active = typography.fontFamily === font.id;
                    return (
                      <button
                        key={font.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-glass-press="subtle"
                        onClick={() => handleChangeFontFamily(font.id)}
                        className={`relative rounded-xl px-3 py-2.5 text-left transition-colors cursor-pointer min-h-[66px] flex flex-col justify-between ${
                          index === 0 ? 'col-span-2 sm:col-span-1' : ''
                        } ${
                          active
                            ? 'bg-[#FFFFFF] dark:bg-[#2E2E2B] border border-[#2383E2] dark:border-[#529CCA] shadow-[0_1px_4px_rgba(35,131,226,0.12)]'
                            : 'bg-[#FFFFFF]/70 dark:bg-[#1B1B1A] border border-black/[0.06] dark:border-white/[0.07] hover:bg-[#FFFFFF] dark:hover:bg-[#262624]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className="text-[17px] font-semibold leading-none text-[#191919] dark:text-[#EBEBEB]"
                            style={{ fontFamily: font.cssStack }}
                          >
                            {font.sample}
                          </span>
                          {active && (
                            <span className="w-4 h-4 rounded-full bg-[#2383E2] text-white inline-flex items-center justify-center shrink-0">
                              <Check className="w-2.5 h-2.5" strokeWidth={3} />
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 min-w-0">
                          <div className="text-[13px] font-medium text-[#191919] dark:text-[#EBEBEB] truncate">
                            {font.label}
                          </div>
                          <div className="text-[11px] text-[#8A8985] dark:text-[#8E8C87] truncate mt-0.5">
                            {font.subtitle}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Reading Font Size */}
              <div>
                <div className="flex items-center justify-between mb-2 px-0.5">
                  <span className="text-[12.5px] font-medium text-[#787774] dark:text-[#9B9A97]">
                    阅读字号
                  </span>
                  <span className="text-[12px] text-[#9B9A97] dark:text-[#7F7E7A] select-none" aria-hidden="true">
                    <span className="text-[11px]">A</span>
                    <span className="mx-1.5 opacity-50">—</span>
                    <span className="text-[14px] font-medium">A</span>
                  </span>
                </div>
                <NotionGlassSegmented<FontSizeId>
                  ariaLabel="阅读字号"
                  value={typography.fontSize}
                  onChange={handleChangeFontSize}
                  options={FONT_SIZE_PRESETS.map((preset) => ({
                    value: preset.id,
                    label: preset.label,
                    ariaLabel: `${preset.label}字号（${preset.hint}）`,
                  }))}
                />
              </div>
            </div>
          </section>

          {/* 2. PWA Installation (Mandatory per pwa-integration skill) */}
          {!isInstalled && (
            <section aria-label="安装为桌面应用">
              <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-2.5 px-1">
                iPhone / 桌面 PWA 安装
              </h2>
              <div className="p-4 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07] flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[15px] font-medium">安装到主屏幕</div>
                  <div className="text-[13px] text-[#777773] dark:text-[#8E8C87] mt-0.5">
                    全屏独立窗口运行，支持安全区适配与本地 IndexedDB 离线草稿
                  </div>
                </div>
                {isInstallable ? (
                  <button
                    type="button"
                    onClick={() => void install()}
                    className="shrink-0 h-10 px-4 rounded-xl bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] text-[14px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Smartphone className="w-4 h-4" />
                    <span>立即安装</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowIOSGuide(true)}
                    className="shrink-0 h-10 px-4 rounded-xl bg-black/[0.07] dark:bg-white/[0.10] text-[14px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Share className="w-4 h-4" />
                    <span>{isIOS ? 'iOS 安装步骤' : '安装指南'}</span>
                  </button>
                )}
              </div>
            </section>
          )}

          {/* 3. Multi-Protocol Model Registry & Verification */}
          <section aria-label="模型与协议">
            <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-1 px-1">
              模型与多协议适配
            </h2>
            <p className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] mb-3 px-1">
              选择要使用的默认模型。服务商配置支持自动获取模型列表和手动填写 ID，保存后密钥仅由服务端读取。
            </p>
            <button type="button" onClick={() => onChangeDefaultModel('')} className="mb-2 min-h-9 px-2 text-[13px] text-[#787774] underline">
              {defaultModelRef ? '清除默认模型' : '每次新对话手动选模型'}
            </button>
            <div className="space-y-2.5">
              {providers.map((prov) => {
                const test = testResults[prov.id];
                return (
                  <div
                    key={prov.id}
                    className="p-3.5 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07] space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[15px] font-medium">{prov.name}</div>
                        <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] truncate mt-0.5">
                          {prov.configured ? '服务端已就绪' : `待配置：${prov.envVarHint}`} · {prov.baseUrlDisplay}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                      <button type="button" onClick={() => openProvider(prov)} className="h-9 px-2 rounded-xl text-[13px]">配置</button>
                      <button
                        type="button"
                        onClick={() => void handleTestProvider(prov.id)}
                        disabled={testingProto === prov.id}
                        className="shrink-0 h-9 px-3 rounded-xl bg-black/[0.06] dark:bg-white/[0.09] text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap hover:bg-black/[0.10] dark:hover:bg-white/[0.14]"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${testingProto === prov.id ? 'animate-spin' : ''}`}
                        />
                        <span>测试回复</span>
                      </button>
                      </div>
                    </div>

                    {test && (
                      <div
                        className={`text-[12.5px] px-3 py-2 rounded-xl ${
                          test.ok
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {test.message}
                        {test.latencyMs > 0 ? ` · ${test.latencyMs}ms` : ''}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-1.5">
                      {prov.models.map((m) => {
                        const active = m.id === defaultModelRef;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => onChangeDefaultModel(m.id)}
                            className={`h-8 px-3 rounded-lg text-[13px] inline-flex items-center gap-1.5 transition-colors ${
                              active
                                ? 'bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] font-medium'
                                : 'bg-black/[0.05] dark:bg-white/[0.06] text-[#272725] dark:text-[#EBEBEB]'
                            }`}
                          >
                            {active && <Check className="w-3.5 h-3.5" />}
                            <span>{m.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 3b. Fast model for in-editor AI */}
          <section aria-label="编辑器 AI 模型">
            <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-1 px-1">编辑器 AI 模型</h2>
            <p className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] mb-3 px-1">
              用于选区改写、续写与空格唤起的 AI。可单独选择模型，或跟随默认模型。
            </p>
            <div className="flex flex-wrap gap-1.5 p-3 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07]">
              {[{ id: '', label: '跟随默认模型' }, ...providers.filter((p) => p.configured).flatMap((p) => p.models.map((m) => ({ id: m.id, label: `${p.name} · ${m.label}` })))].map((m) => {
                const active = (fastModelRef || '') === m.id;
                return (
                  <button
                    key={m.id || 'default'}
                    type="button"
                    onClick={() => onChangeFastModel(m.id)}
                    className={`h-8 px-3 rounded-lg text-[13px] inline-flex items-center gap-1.5 transition-colors ${
                      active
                        ? 'bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] font-medium'
                        : 'bg-black/[0.05] dark:bg-white/[0.06] text-[#272725] dark:text-[#EBEBEB]'
                    }`}
                  >
                    {active && <Check className="w-3.5 h-3.5" />}
                    <span>{m.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 4. Import & Backup Export */}
          <section aria-label="导入与导出">
            <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-2.5 px-1">
              导入与备份导出
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="p-4 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07] flex items-center gap-3 text-left hover:bg-[#EAEAE8] dark:hover:bg-[#31312E]"
              >
                <span className="w-10 h-10 rounded-xl bg-black/[0.06] dark:bg-white/[0.08] flex items-center justify-center shrink-0">
                  <Upload className="w-5 h-5" />
                </span>
                <div className="min-w-0">
                  <div className="text-[15px] font-medium">导入 Markdown / HTML</div>
                  <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87]">
                    先预览映射结构，再批量生成页面
                  </div>
                </div>
              </button>

              <a
                href="/api/export"
                download
                className="p-4 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07] flex items-center gap-3 text-left hover:bg-[#EAEAE8] dark:hover:bg-[#31312E]"
              >
                <span className="w-10 h-10 rounded-xl bg-black/[0.06] dark:bg-white/[0.08] flex items-center justify-center shrink-0">
                  <Download className="w-5 h-5" />
                </span>
                <div className="min-w-0">
                  <div className="text-[15px] font-medium">导出完整备份</div>
                  <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87]">
                    包含笔记、对话、历史版本及附件原件
                  </div>
                </div>
              </a>
            </div>
          </section>

          <button type="button" className="min-h-11 px-3 text-[14px] underline" onClick={() => backupInput.current?.click()}>从备份恢复</button>
          {recovery.length > 0 && (
            <section aria-label="本地恢复草稿" className="space-y-2">
              <h2 className="text-[14px] font-medium">本地恢复草稿</h2>
              {recovery.map(({ draft }) => (
                <button type="button" key={draft.draftId} className="flex items-center gap-2 min-h-11 px-2 underline" onClick={() => {
                  const blocks = draft.blocks.map((block, index) => ({ ...block, pageId: draft.base.id, orderKey: index + 1, updatedAt: draft.base.updatedAt }));
                  const url = URL.createObjectURL(new Blob([blocksToMarkdown(draft.title, blocks)], { type: 'text/markdown;charset=utf-8' }));
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = (draft.title || '本地草稿') + '.md';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                }}><Download className="w-4 h-4" />{draft.title || '无标题'}</button>
              ))}
            </section>
          )}

          {/* 5. Trash (Soft-deleted pages with restore & explicit confirmed delete) */}
          <section ref={trashSection} aria-label="回收站">
            <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-2.5 px-1">
              回收站 ({trashedPages.length})
            </h2>
            {trashedPages.length === 0 ? (
              <div className="p-4 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] text-[14px] text-[#777773] dark:text-[#8E8C87]">
                回收站为空。移入回收站的页面可随时在此恢复。
              </div>
            ) : (
              <div className="space-y-1.5">
                {trashedPages.map((p) => (
                  <div
                    key={p.id}
                    className="p-3 rounded-2xl bg-[#F4F4F3] dark:bg-[#282826] border border-black/[0.06] dark:border-white/[0.07] flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span>{p.icon || '📄'}</span>
                      <span className="text-[15px] truncate">{p.title || '无标题'}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => onRestorePage(p.id)}
                        aria-label={`恢复页面 ${p.title}`}
                        className="h-9 px-3 rounded-xl bg-black/[0.06] dark:bg-white/[0.09] text-[13px] inline-flex items-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>恢复</span>
                      </button>

                      {confirmDeleteId === p.id ? (
                        <button
                          type="button"
                          onClick={() => {
                            onPermanentDeletePage(p.id);
                            setConfirmDeleteId(null);
                          }}
                          className="h-9 px-3 rounded-xl bg-red-600 text-white text-[13px] font-medium"
                        >
                          确认彻底删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(p.id)}
                          aria-label={`彻底删除页面 ${p.title}`}
                          className="w-9 h-9 rounded-xl flex items-center justify-center text-red-500 hover:bg-red-500/10"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {trashedPages.length > 0 && (
              <button type="button" onClick={async () => {
                if (!confirmEmpty) { setConfirmEmpty(true); return; }
                setEmptyingTrash(true);
                try { await api.emptyTrash(); onImportCommitted(); setConfirmEmpty(false); onNotify('已清空回收站'); }
                catch (error) { onNotify(error instanceof Error ? error.message : '清空失败'); }
                finally { setEmptyingTrash(false); }
              }} disabled={emptyingTrash} className="min-h-11 px-2 text-red-600 text-[14px]">
                {confirmEmpty ? '确认清空回收站' : '清空回收站'}
              </button>
            )}
          </section>
          <div className="pt-2 border-t border-black/[0.06] dark:border-white/[0.07] flex items-center justify-between gap-3">
            <button type="button" onClick={() => void onLogout().catch(() => onNotify('退出失败'))} className="min-h-11 px-2 text-[14px] text-[#787774]">退出登录</button>
            <div className="flex items-center gap-2.5 text-[12.5px] text-[#8F8E8A] dark:text-[#8E8C87]">
              <span className="tabular-nums">
                myNotion v{document.querySelector('meta[name="mynotion-release"]')?.getAttribute('content') || '2.4.0'}
              </span>
              <button
                type="button"
                onClick={async () => {
                  if (navigator.onLine === false) {
                    onNotify('当前处于离线模式，联网后再刷新版本');
                    return;
                  }
                  onNotify('正在检查更新并刷新缓存…');
                  try {
                    if ('serviceWorker' in navigator) {
                      const regs = await navigator.serviceWorker.getRegistrations();
                      await Promise.all(regs.map((r) => r.unregister()));
                    }
                    if ('caches' in window) {
                      const keys = await caches.keys();
                      await Promise.all(keys.map((k) => caches.delete(k)));
                    }
                  } catch {
                    // ignore cache cleanup failures and still hard reload
                  }
                  window.location.reload();
                }}
                className="h-8 px-2.5 rounded-lg bg-black/[0.045] dark:bg-white/[0.06] text-[12.5px] text-[#37352F] dark:text-[#EBEBEB] inline-flex items-center gap-1 hover:bg-black/[0.08] dark:hover:bg-white/[0.1]"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>刷新版本</span>
              </button>
            </div>
          </div>
        </div>
      </main>

      <ActionSheet open={Boolean(providerEdit)} title={providerEdit?.name} onClose={() => { setProviderEdit(null); setProviderKey(''); }}>
        <form className="space-y-3 px-3 pb-3" onSubmit={(event) => { event.preventDefault(); void saveProvider(false); }}>
          <label className="block text-[13px]">API 地址
            <input type="url" value={providerEndpoint} onChange={(event) => setProviderEndpoint(event.target.value)} className="mt-1 block min-h-11 w-full rounded-xl bg-black/5 dark:bg-white/8 px-3" placeholder="使用服务商默认地址" />
          </label>
          <label className="block text-[13px]">API Key
            <input type="password" autoComplete="off" value={providerKey} onChange={(event) => setProviderKey(event.target.value)} className="mt-1 block min-h-11 w-full rounded-xl bg-black/5 dark:bg-white/8 px-3" placeholder="留空沿用现有密钥" />
          </label>
          <label className="block text-[13px]">模型 ID，每行一个
            <textarea rows={4} value={providerModels} onChange={(event) => setProviderModels(event.target.value)} className="mt-1 block w-full rounded-xl bg-black/5 dark:bg-white/8 px-3 py-2" />
          </label>
          {providerError && <p role="status" className="text-[13px] text-amber-700 dark:text-amber-400">{providerError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={savingProvider} onClick={() => void saveProvider(true)} className="min-h-11 px-3 text-[14px]">保存并获取模型</button>
            <button type="submit" disabled={savingProvider} className="min-h-11 rounded-xl bg-[#272725] dark:bg-[#EBEBEB] px-4 text-[14px] text-white dark:text-[#191919]">保存</button>
          </div>
        </form>
      </ActionSheet>
      <ActionSheet open={Boolean(backup)} title="恢复工作区备份" onClose={() => { if (!backupBusy) setBackup(null); }}>
        <div className="space-y-3 px-3 pb-3 text-[14px]">
          <p>恢复 {backup?.name} 会替换当前工作区的已同步内容。</p>
          <button type="button" onClick={() => void restoreBackup()} disabled={backupBusy} className="min-h-11 rounded-xl bg-[#272725] dark:bg-[#EBEBEB] px-4 text-white dark:text-[#191919]">
            {backupBusy ? '恢复中…' : '恢复备份'}
          </button>
        </div>
      </ActionSheet>

      {/* Import Preview Sheet */}
      <ActionSheet
        open={Boolean(importPreview)}
        title="导入预览"
        subtitle={importPreview ? `已解析 ${importPreview.length} 个页面，确认后写入工作区` : ''}
        onClose={() => setImportPreview(null)}
      >
        {importPreview && (
          <div className="p-2 space-y-3">
            <div className="space-y-1.5 max-h-[45dvh] overflow-y-auto">
              {importPreview.map((item) => (
                <div
                  key={item.tempId}
                  className="p-3 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[15px] font-medium truncate">
                      {item.icon || '📄'} {item.title}
                    </span>
                    <span className="text-[12px] text-[#777773] tabular-nums shrink-0">
                      {item.blockCount} 个块
                    </span>
                  </div>
                  {item.warnings.length > 0 && (
                    <div className="text-[12px] text-amber-500 mt-1">{item.warnings.join('；')}</div>
                  )}
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setImportPreview(null)}
                className="h-10 px-4 rounded-xl text-[14px] text-[#777773]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={() => void handleCommitImport()}
                className="h-10 px-5 rounded-xl text-[14px] font-medium bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] disabled:opacity-40"
              >
                {importing ? '导入中…' : '确认导入工作区'}
              </button>
            </div>
          </div>
        )}
      </ActionSheet>

      {/* iOS Safari Add to Home Screen Guide */}
      <ActionSheet
        open={showIOSGuide}
        title="添加到主屏幕 (PWA)"
        onClose={() => setShowIOSGuide(false)}
      >
        <div className="p-3 space-y-3 text-[14.5px] leading-[1.6] text-[#272725] dark:text-[#EBEBEB]">
          <p>在 iPhone Safari 中安装本工作台以获得原生全屏体验：</p>
          <ol className="list-decimal pl-5 space-y-1.5 text-[#555552] dark:text-[#C5C4BF]">
            <li>点击 Safari 底部工具栏中的 <strong>分享</strong> 图标。</li>
            <li>向下滚动操作列表，轻点 <strong>添加到主屏幕</strong>。</li>
            <li>确认名称后点击右上角 <strong>添加</strong>，即可像原生 App 一样独立全屏启动。</li>
          </ol>
          <button
            type="button"
            onClick={() => setShowIOSGuide(false)}
            className="w-full h-11 rounded-xl bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] font-medium mt-2"
          >
            知道了
          </button>
        </div>
      </ActionSheet>
    </div>
  );
};
