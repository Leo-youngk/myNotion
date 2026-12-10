import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageIcon } from './PageIcon';
import {
  ArchiveRestore,
  BarChart3,
  CaseSensitive,
  Download,
  FileClock,
  Globe,
  Info,
  Lightbulb,
  MessageCircle,
  PenLine,
  PlusSquare,
  SunMoon,
  Trash2,
  Type,
  Upload,
  UserRound,
  Sparkles,
  Youtube,
} from 'lucide-react';
import type { AiAvatarId, ImportPreviewItem, Page, ProviderMetadata, ThemePreference, WebSearchSettingsSummary } from '../types/workspace';
import { getAiAvatarMeta } from '../lib/aiAvatar';
import { recoverableDrafts, type LocalDraft } from '../lib/offlineSync';
import { blocksToMarkdown } from '../lib/workspaceLogic';
import { api } from '../lib/api';
import { usePWAInstall } from '../hooks/usePWAInstall';
import {
  getFontFamilyPreset,
  getFontSizePreset,
  loadTypographyPreferences,
  saveTypographyPreferences,
  type FontFamilyId,
  type FontSizeId,
} from '../lib/typography';
import { describeModelChoice, providerDisplayName } from '../lib/providerDisplay';
import { displayTitle } from '../lib/pageTitle';
import { ActionSheet } from './ActionSheet';
import { NotionAiAvatar } from './NotionIcons';
import { SettingsGroup, SettingsPage, SettingsRow } from './settings/ui';
import { SettingsStack, type StackScreen } from './settings/SettingsStack';
import { AiServiceAdvancedPage, AiServiceDetailPage, AiServicesListPage, ModelPickerPage } from './settings/AiPages';
import { WebSearchPage } from './settings/WebSearchPage';
import { CostObservabilityPage } from './settings/CostObservabilityPage';
import { AiAvatarPage, FontPage, FontSizePage, ThemePage, themeLabel } from './settings/AppearancePages';
import { DraftsPage, TrashPage } from './settings/DataPages';
import { AboutAdvancedPage, AboutPage, InstallPage, TipsPage } from './settings/MorePages';
import { YoutubeReaderPage } from './settings/YoutubeReaderPage';

export const APP_VERSION = '2.5.0';
export const SHOW_AI_USAGE_STORAGE_KEY = 'notion_show_ai_usage';
export const SHOW_AI_USAGE_EVENT = 'mynotion:show-ai-usage';

interface SettingsViewProps {
  theme: ThemePreference;
  aiAvatar: AiAvatarId;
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
  onChangeAiAvatar: (avatar: AiAvatarId) => void;
  onChangeDefaultModel: (modelRef: string) => void;
  onChangeFastModel: (modelRef: string) => void;
  onRestorePage: (pageId: string) => void;
  onPermanentDeletePage: (pageId: string) => void;
  onImportCommitted: () => void;
  onNotify: (msg: string) => void;
  globalRules?: string;
  onSaveGlobalRules?: (rules: string) => Promise<void>;
  webSearch?: WebSearchSettingsSummary;
  onWebSearchChanged?: (summary: WebSearchSettingsSummary) => void;
  /** Whether the deployment uses an access code. When omitted, Settings asks `/api/auth/status`. */
  authRequired?: boolean;
}

type Route =
  | { kind: 'personal-preferences' }
  | { kind: 'youtube-reader' }
  | { kind: 'ai-services' }
  | { kind: 'ai-service'; id: string }
  | { kind: 'ai-service-advanced'; id: string }
  | { kind: 'web-search' }
  | { kind: 'ai-avatar' }
  | { kind: 'chat-model' }
  | { kind: 'writing-model' }
  | { kind: 'ai-telemetry' }
  | { kind: 'theme' }
  | { kind: 'font' }
  | { kind: 'font-size' }
  | { kind: 'trash' }
  | { kind: 'drafts' }
  | { kind: 'install' }
  | { kind: 'tips' }
  | { kind: 'about' }
  | { kind: 'about-advanced' };

const readShowAiUsage = () => {
  try {
    return localStorage.getItem(SHOW_AI_USAGE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
};

const appVersion = () =>
  (typeof document !== 'undefined' && document.querySelector('meta[name="mynotion-release"]')?.getAttribute('content')) || APP_VERSION;

const rowIcon = (Icon: React.ComponentType<{ className?: string; strokeWidth?: number }>) => (
  <Icon className="w-[21px] h-[21px]" strokeWidth={1.8} />
);

export const SettingsView: React.FC<SettingsViewProps> = ({
  theme,
  aiAvatar,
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
  onChangeAiAvatar,
  onChangeDefaultModel,
  onChangeFastModel,
  onRestorePage,
  onPermanentDeletePage,
  onImportCommitted,
  onNotify,
  globalRules = '',
  onSaveGlobalRules,
  webSearch,
  onWebSearchChanged,
  authRequired,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [stack, setStack] = useState<Route[]>(() => (openTrash ? [{ kind: 'trash' }] : []));
  const [preferencesDraft, setPreferencesDraft] = useState(globalRules);
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [typography, setTypography] = useState(() => loadTypographyPreferences());
  const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof recoverableDrafts>>>([]);
  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);
  const [envProviderIds, setEnvProviderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [fetchedAuthRequired, setFetchedAuthRequired] = useState(false);
  const [showAiUsage, setShowAiUsage] = useState(readShowAiUsage);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    setPreferencesDraft(globalRules);
  }, [globalRules]);

  const [backup, setBackup] = useState<File | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupProgress, setBackupProgress] = useState(0);
  const [importPreview, setImportPreview] = useState<ImportPreviewItem[] | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const backupInput = useRef<HTMLInputElement | null>(null);

  const push = useCallback((route: Route) => setStack((prev) => [...prev, route]), []);
  const pop = useCallback(() => setStack((prev) => prev.slice(0, -1)), []);

  useEffect(() => {
    if (!openTrash) return;
    setStack((prev) => (prev.length === 1 && prev[0].kind === 'trash' ? prev : [{ kind: 'trash' }]));
    onTrashHandled?.();
  }, [openTrash, onTrashHandled]);

  useEffect(() => {
    void recoverableDrafts().then(setRecovery).catch(() => {});
  }, [trashedPages]);

  useEffect(() => {
    if (authRequired !== undefined) return;
    let alive = true;
    void api
      .authStatus()
      .then((status) => {
        if (alive) setFetchedAuthRequired(Boolean(status.required));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [authRequired]);
  const showLogout = authRequired ?? fetchedAuthRequired;

  // ---- Appearance ----
  const changeFontFamily = (fontFamily: FontFamilyId) => {
    setTypography((prev) => {
      const next = { ...prev, fontFamily };
      saveTypographyPreferences(next);
      return next;
    });
  };
  const changeFontSize = (fontSize: FontSizeId) => {
    setTypography((prev) => {
      const next = { ...prev, fontSize };
      saveTypographyPreferences(next);
      return next;
    });
  };

  // ---- Data ----
  const handleSelectImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    try {
      const files: { name: string; content: string }[] = [];
      for (const file of Array.from(fileList).slice(0, 20)) files.push({ name: file.name, content: await file.text() });
      const res = await api.previewImport(files);
      setImportPreview(res.items);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '读取文件失败');
    }
  };

  const handleCommitImport = async () => {
    if (!importPreview || importPreview.length === 0 || importing) return;
    setImporting(true);
    try {
      const res = await api.commitImport(importPreview, null);
      setImportPreview(null);
      onImportCommitted();
      onNotify(`已导入 ${res.created.length} 个页面`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '导入失败');
    } finally {
      setImporting(false);
    }
  };

  const restoreBackup = async () => {
    if (!backup || backupBusy) return;
    setBackupBusy(true);
    setBackupProgress(0);
    try {
      await api.restoreBackup(backup, setBackupProgress);
      onImportCommitted();
      setBackup(null);
      onNotify('已从备份恢复');
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '恢复失败');
    } finally {
      setBackupBusy(false);
    }
  };

  const emptyTrash = async () => {
    try {
      await api.emptyTrash();
      onImportCommitted();
      onNotify('已清空回收站');
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '清空失败');
    }
  };

  const exportDraft = (draft: LocalDraft) => {
    const blocks = draft.blocks.map((block, index) => ({
      ...block,
      pageId: draft.base.id,
      orderKey: index + 1,
      updatedAt: draft.base.updatedAt,
    }));
    const title = displayTitle(draft.title);
    const url = URL.createObjectURL(new Blob([blocksToMarkdown(title, blocks)], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = title.replace(/[\\/:*?"<>|]/g, '_') + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // ---- About ----
  const toggleAiUsage = (next: boolean) => {
    setShowAiUsage(next);
    try {
      localStorage.setItem(SHOW_AI_USAGE_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // storage unavailable (private mode)
    }
    window.dispatchEvent(new CustomEvent(SHOW_AI_USAGE_EVENT, { detail: next }));
  };

  const checkForUpdate = async () => {
    if (checkingUpdate) return;
    if (navigator.onLine === false) {
      onNotify('现在没有网络，联网后再试');
      return;
    }
    setCheckingUpdate(true);
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
      if (reg) await reg.update();
      onNotify(reg && (reg.installing || reg.waiting) ? '发现新版本，马上自动更新' : '已是最新版本');
    } catch {
      onNotify('检查更新失败，请稍后再试');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const clearCacheAndReload = async () => {
    if (navigator.onLine === false) {
      onNotify('现在没有网络，联网后再试');
      return;
    }
    onNotify('正在清除缓存…');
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
      // ignore cleanup failures and still reload
    }
    window.location.reload();
  };

  const handleInstallRow = async () => {
    if (isInstallable) {
      const ok = await install();
      if (ok) onNotify('已添加到主屏幕');
      return;
    }
    push({ kind: 'install' });
  };

  // ---- Derived values ----
  const connectedCount = providers.filter((p) => p.configured).length;
  const chatChoice = describeModelChoice(providers, defaultModelRef, '自动');
  const writingChoice = describeModelChoice(providers, fastModelRef, '与对话相同');
  const version = appVersion();

  const staleDetail = (choice: { text: string; stale: boolean }) =>
    choice.stale ? <span className="text-[#C4610F] dark:text-[#F0A045]">{choice.text}</span> : choice.text;

  const routeTitle = (route: Route): string => {
    switch (route.kind) {
      case 'personal-preferences':
        return '个人偏好';
      case 'ai-services':
        return 'AI 服务';
      case 'ai-service': {
        const p = providers.find((item) => item.id === route.id);
        return p ? providerDisplayName(p) : 'AI 服务';
      }
      case 'ai-service-advanced':
        return '高级';
      case 'web-search':
        return '联网搜索';
      case 'ai-avatar':
        return 'AI 助手头像';
      case 'chat-model':
        return '对话默认模型';
      case 'writing-model':
        return '写作助手模型';
      case 'ai-telemetry':
        return '用量与成本';
      case 'youtube-reader':
        return 'YouTube 视频读取';
      case 'theme':
        return '主题';
      case 'font':
        return '字体';
      case 'font-size':
        return '字号';
      case 'trash':
        return '回收站';
      case 'drafts':
        return '未同步的草稿';
      case 'install':
        return '添加到主屏幕';
      case 'tips':
        return '使用技巧';
      case 'about':
        return '关于';
      case 'about-advanced':
        return '高级';
    }
  };

  const renderRoute = (route: Route, index: number): React.ReactNode => {
    const backLabel = index === 0 ? '设置' : routeTitle(stack[index - 1]);
    switch (route.kind) {
      case 'personal-preferences': {
        const dirty = preferencesDraft.trim() !== globalRules.trim();
        return (
          <SettingsPage title="个人偏好" backLabel={backLabel} onBack={pop}>
            <div className="space-y-4">
              <p className="px-1 text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                写下你希望 Claude 在所有对话中始终遵守的通用习惯，例如回答语言、语气、或整理笔记的方式。具体场景的专属规则建议放进「项目」里。
              </p>
              <textarea
                rows={8}
                value={preferencesDraft}
                onChange={(e) => setPreferencesDraft(e.target.value)}
                placeholder="例如：默认使用简洁中文回答，先给结论再展开；整理笔记时避免废话，重点用列表清晰呈现。"
                className="w-full rounded-[20px] bg-[var(--surface-composer)] border border-[var(--border-hairline)] p-4 text-[15px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none resize-y"
              />
              <button
                type="button"
                disabled={!dirty || savingPreferences || !onSaveGlobalRules}
                onClick={async () => {
                  if (!onSaveGlobalRules) return;
                  setSavingPreferences(true);
                  try {
                    await onSaveGlobalRules(preferencesDraft.trim());
                    pop();
                  } finally {
                    setSavingPreferences(false);
                  }
                }}
                className="w-full h-11 rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] text-[15px] font-medium disabled:opacity-40 active:scale-[0.985] transition-all"
              >
                {savingPreferences ? '保存中…' : '保存个人偏好'}
              </button>
            </div>
          </SettingsPage>
        );
      }
      case 'ai-services':
        return (
          <AiServicesListPage
            providers={providers}
            backLabel={backLabel}
            onBack={pop}
            onOpenService={(id) => push({ kind: 'ai-service', id })}
          />
        );
      case 'ai-service':
      case 'ai-service-advanced': {
        const provider = providers.find((p) => p.id === route.id);
        if (!provider) {
          return <AiServicesListPage providers={providers} backLabel={backLabel} onBack={pop} onOpenService={(id) => push({ kind: 'ai-service', id })} />;
        }
        if (route.kind === 'ai-service-advanced') {
          return <AiServiceAdvancedPage provider={provider} onBack={pop} onProvidersChanged={onProvidersChanged} onNotify={onNotify} />;
        }
        return (
          <AiServiceDetailPage
            key={provider.id}
            provider={provider}
            defaultModelRef={defaultModelRef}
            fastModelRef={fastModelRef}
            envProviderIds={envProviderIds}
            onBack={pop}
            onOpenAdvanced={() => push({ kind: 'ai-service-advanced', id: provider.id })}
            onProvidersChanged={onProvidersChanged}
            onChangeDefaultModel={onChangeDefaultModel}
            onChangeFastModel={onChangeFastModel}
            onLearnEnvProvider={(id) => setEnvProviderIds((prev) => new Set([...prev, id]))}
            onRemoved={pop}
            onNotify={onNotify}
          />
        );
      }
      case 'web-search':
        return (
          <WebSearchPage
            initialSummary={webSearch}
            backLabel={backLabel}
            onBack={pop}
            onChanged={(next) => onWebSearchChanged?.(next)}
            onNotify={onNotify}
          />
        );
      case 'ai-avatar':
        return <AiAvatarPage value={aiAvatar} onBack={pop} onChange={onChangeAiAvatar} />;
      case 'chat-model':
        return (
          <ModelPickerPage
            title="对话默认模型"
            backLabel={backLabel}
            providers={providers}
            value={defaultModelRef}
            emptyLabel="自动"
            emptyFooter="“自动”会使用已连接服务的第一个模型。"
            onBack={pop}
            onChange={onChangeDefaultModel}
            onOpenServices={() => push({ kind: 'ai-services' })}
          />
        );
      case 'writing-model':
        return (
          <ModelPickerPage
            title="写作助手模型"
            backLabel={backLabel}
            providers={providers}
            value={fastModelRef}
            emptyLabel="与对话相同"
            emptyFooter="写作助手用于编辑器里的空格、“/AI”和选中文字改写。选一个快一点的模型，响应会更及时。"
            onBack={pop}
            onChange={onChangeFastModel}
            onOpenServices={() => push({ kind: 'ai-services' })}
          />
        );
      case 'ai-telemetry':
        return <CostObservabilityPage backLabel={backLabel} onBack={pop} onNotify={onNotify} />;
      case 'youtube-reader':
        return <YoutubeReaderPage onBack={pop} />;
      case 'theme':
        return <ThemePage theme={theme} onBack={pop} onChange={onChangeTheme} />;
      case 'font':
        return <FontPage value={typography.fontFamily} onBack={pop} onChange={changeFontFamily} />;
      case 'font-size':
        return <FontSizePage value={typography.fontSize} onBack={pop} onChange={changeFontSize} />;
      case 'trash':
        return (
          <TrashPage
            pages={trashedPages}
            onBack={pop}
            onRestore={onRestorePage}
            onDelete={onPermanentDeletePage}
            onEmpty={emptyTrash}
          />
        );
      case 'drafts':
        return <DraftsPage drafts={recovery} onBack={pop} onExport={exportDraft} />;
      case 'install':
        return <InstallPage isIOS={isIOS} onBack={pop} />;
      case 'tips':
        return <TipsPage onBack={pop} />;
      case 'about':
        return (
          <AboutPage
            version={version}
            checking={checkingUpdate}
            onBack={pop}
            onCheckUpdate={() => void checkForUpdate()}
            onOpenAdvanced={() => push({ kind: 'about-advanced' })}
          />
        );
      case 'about-advanced':
        return (
          <AboutAdvancedPage
            showAiUsage={showAiUsage}
            onBack={pop}
            onToggleAiUsage={toggleAiUsage}
            onClearCache={() => void clearCacheAndReload()}
          />
        );
    }
  };

  const screens: StackScreen[] = stack.map((route, index) => ({
    key: `${index}:${route.kind}:${'id' in route ? route.id : ''}`,
    node: renderRoute(route, index),
  }));

  const root = (
    <SettingsPage title="设置" onBack={onClose} largeTitle>
      <SettingsGroup header="AI" inset="icon" footer="个人偏好会在所有对话中自动生效；针对特定任务的固定规则建议建一个项目。">
        <SettingsRow
          icon={rowIcon(UserRound)}
          label="个人偏好"
          detail={globalRules.trim() ? '已设置' : '未设置'}
          chevron
          onClick={() => push({ kind: 'personal-preferences' })}
        />
        <SettingsRow
          icon={<NotionAiAvatar avatar={aiAvatar} size={23} />}
          label="AI 助手头像"
          detail={getAiAvatarMeta(aiAvatar).name}
          chevron
          onClick={() => push({ kind: 'ai-avatar' })}
        />
        <SettingsRow
          icon={rowIcon(Sparkles)}
          label="AI 服务"
          detail={connectedCount > 0 ? `已连接 ${connectedCount}` : '未连接'}
          chevron
          onClick={() => push({ kind: 'ai-services' })}
        />
        <SettingsRow
          icon={rowIcon(Globe)}
          label="联网搜索"
          detail={webSearch?.configured ? '已配置' : '未配置'}
          chevron
          onClick={() => push({ kind: 'web-search' })}
        />
        <SettingsRow
          icon={rowIcon(MessageCircle)}
          label="对话默认模型"
          detail={staleDetail(chatChoice)}
          chevron
          onClick={() => push({ kind: 'chat-model' })}
        />
        <SettingsRow
          icon={rowIcon(PenLine)}
          label="写作助手模型"
          detail={staleDetail(writingChoice)}
          chevron
          onClick={() => push({ kind: 'writing-model' })}
        />
        <SettingsRow
          icon={rowIcon(BarChart3)}
          label="用量与成本"
          chevron
          onClick={() => push({ kind: 'ai-telemetry' })}
        />
        <SettingsRow icon={rowIcon(Youtube)} label="YouTube 视频读取" chevron onClick={() => push({ kind: 'youtube-reader' })} />
      </SettingsGroup>

      <SettingsGroup header="外观" inset="icon">
        <SettingsRow icon={rowIcon(SunMoon)} label="主题" detail={themeLabel(theme)} chevron onClick={() => push({ kind: 'theme' })} />
        <SettingsRow
          icon={rowIcon(Type)}
          label="字体"
          detail={getFontFamilyPreset(typography.fontFamily).label}
          chevron
          onClick={() => push({ kind: 'font' })}
        />
        <SettingsRow
          icon={rowIcon(CaseSensitive)}
          label="字号"
          detail={getFontSizePreset(typography.fontSize).label}
          chevron
          onClick={() => push({ kind: 'font-size' })}
        />
      </SettingsGroup>

      <SettingsGroup header="数据" inset="icon" footer="导出的备份包含全部笔记、对话、历史版本和附件。">
        <SettingsRow
          icon={rowIcon(Trash2)}
          label="回收站"
          detail={trashedPages.length > 0 ? String(trashedPages.length) : undefined}
          chevron
          onClick={() => push({ kind: 'trash' })}
        />
        <SettingsRow icon={rowIcon(Upload)} label="导入 Markdown / HTML" onClick={() => fileInputRef.current?.click()} />
        <SettingsRow icon={rowIcon(Download)} label="导出备份" href="/api/export" download />
        <SettingsRow icon={rowIcon(ArchiveRestore)} label="从备份恢复…" onClick={() => backupInput.current?.click()} />
        {recovery.length > 0 && (
          <SettingsRow
            icon={rowIcon(FileClock)}
            label="未同步的草稿"
            detail={String(recovery.length)}
            chevron
            onClick={() => push({ kind: 'drafts' })}
          />
        )}
      </SettingsGroup>

      <SettingsGroup inset="icon">
        {!isInstalled && (
          <SettingsRow
            icon={rowIcon(PlusSquare)}
            label="添加到主屏幕"
            chevron={!isInstallable}
            onClick={() => void handleInstallRow()}
          />
        )}
        <SettingsRow icon={rowIcon(Lightbulb)} label="使用技巧" chevron onClick={() => push({ kind: 'tips' })} />
        <SettingsRow icon={rowIcon(Info)} label="关于" detail={version} chevron onClick={() => push({ kind: 'about' })} />
      </SettingsGroup>

      {showLogout && (
        <SettingsGroup>
          <SettingsRow label="退出登录" tone="destructive" center onClick={() => void onLogout().catch(() => onNotify('退出失败'))} />
          <SettingsRow label="退出所有设备" tone="destructive" center onClick={() => setConfirmLogoutAll(true)} />
        </SettingsGroup>
      )}
    </SettingsPage>
  );

  const importCount = importPreview?.length ?? 0;
  const importWarnings = useMemo(() => (importPreview || []).filter((item) => item.warnings.length > 0).length, [importPreview]);

  return (
    <div className="relative min-h-0 flex-1 flex flex-col h-full overflow-hidden">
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
      <input
        ref={backupInput}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(event) => {
          setBackup(event.target.files?.[0] ?? null);
          event.target.value = '';
        }}
      />

      <SettingsStack root={root} screens={screens} onPop={pop} />

      <ActionSheet open={confirmLogoutAll} title="退出所有设备？" onClose={() => setConfirmLogoutAll(false)}>
        <div className="px-2 pb-2 space-y-2">
          <p className="px-2 pt-1 text-[14.5px] leading-[1.5] text-[#6D6D72] dark:text-[#8D8D93]">
            包括这台设备在内，所有已登录的设备都需要重新输入访问码。尚未同步的编辑会保留，重新登录后自动上传。
          </p>
          <button
            type="button"
            onClick={() => { setConfirmLogoutAll(false); void api.logoutEverywhere().then(() => onLogout()).catch(() => onNotify('退出失败')); }}
            className="w-full h-12 rounded-xl bg-[#FF3B30] text-white text-[16px] font-semibold"
          >
            退出所有设备
          </button>
          <button
            type="button"
            onClick={() => setConfirmLogoutAll(false)}
            className="w-full h-12 rounded-xl bg-black/[0.05] dark:bg-white/[0.08] text-[16px] text-[#191919] dark:text-[#EBEBEB]"
          >
            取消
          </button>
        </div>
      </ActionSheet>
      {/* Restore from backup: destructive confirm */}
      <ActionSheet open={Boolean(backup)} title="从备份恢复" onClose={() => { if (!backupBusy) setBackup(null); }}>
        <div className="px-2 pb-2 space-y-2">
          <p className="px-2 pt-1 text-[14.5px] leading-[1.55] text-[#3A3A3C] dark:text-[#D1D1D6]">
            用「{backup?.name}」替换现在的全部笔记和对话？替换后无法撤销，建议先导出一份备份。
          </p>
          <button
            type="button"
            onClick={() => void restoreBackup()}
            disabled={backupBusy}
            className="w-full h-12 rounded-xl bg-[#FF3B30] text-white text-[16px] font-semibold disabled:opacity-50"
          >
            {backupBusy ? `正在恢复 ${backupProgress}%` : '恢复并替换'}
          </button>
          <button
            type="button"
            disabled={backupBusy}
            onClick={() => setBackup(null)}
            className="w-full h-12 rounded-xl bg-black/[0.05] dark:bg-white/[0.08] text-[16px] text-[#191919] dark:text-[#EBEBEB]"
          >
            取消
          </button>
        </div>
      </ActionSheet>

      {/* Import preview */}
      <ActionSheet
        open={Boolean(importPreview)}
        title="导入预览"
        subtitle={importPreview ? `将新建 ${importCount} 个页面${importWarnings ? `，${importWarnings} 个有提示` : ''}` : ''}
        onClose={() => setImportPreview(null)}
      >
        {importPreview && (
          <div className="p-2 space-y-3">
            <div className="max-h-[calc(var(--viewport-height)*0.45)] overflow-y-auto rounded-xl bg-[#F2F2F7] dark:bg-[#1C1C1E]">
              {importPreview.map((item, index) => (
                <div
                  key={item.tempId}
                  className={`px-3.5 py-2.5 ${index > 0 ? 'border-t border-black/[0.06] dark:border-white/[0.07]' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[15px] font-medium truncate">
                      <PageIcon icon={item.icon} /> {displayTitle(item.title)}
                    </span>
                    <span className="text-[12.5px] text-[#8A8A8E] tabular-nums shrink-0">{item.blockCount} 段</span>
                  </div>
                  {item.warnings.length > 0 && (
                    <div className="text-[12.5px] text-[#C4610F] dark:text-[#F0A045] mt-1">{item.warnings.join('；')}</div>
                  )}
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setImportPreview(null)}
                className="flex-1 h-12 rounded-xl bg-black/[0.05] dark:bg-white/[0.08] text-[16px] text-[#191919] dark:text-[#EBEBEB]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={importing || importCount === 0}
                onClick={() => void handleCommitImport()}
                className="flex-1 h-12 rounded-xl bg-[#2383E2] text-white text-[16px] font-semibold disabled:opacity-40"
              >
                {importing ? '正在导入…' : `导入 ${importCount} 个页面`}
              </button>
            </div>
          </div>
        )}
      </ActionSheet>
    </div>
  );
};
