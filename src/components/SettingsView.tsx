import React, { useRef, useState } from 'react';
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
import { api } from '../lib/api';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { ActionSheet } from './ActionSheet';

interface SettingsViewProps {
  theme: ThemePreference;
  defaultModelRef: string;
  fastModelRef: string;
  providers: ProviderMetadata[];
  trashedPages: Page[];
  onClose: () => void;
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
  onChangeTheme,
  onChangeDefaultModel,
  onChangeFastModel,
  onRestorePage,
  onPermanentDeletePage,
  onImportCommitted,
  onNotify,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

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
      const res = await api.testProvider(protocol);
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
    const files: { name: string; content: string }[] = [];
    for (const file of Array.from(fileList).slice(0, 20)) {
      const content = await file.text();
      files.push({ name: file.name, content });
    }
    try {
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
    <div className="flex-1 flex flex-col h-full bg-[#FFFFFF] dark:bg-[#202020] text-[#272725] dark:text-[#EBEBEB]">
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

      {/* Header */}
      <header
        className="shrink-0 px-3 sm:px-5 pb-3 flex items-center justify-between border-b border-black/[0.06] dark:border-white/[0.07]"
        style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="返回"
          className="h-10 px-1.5 rounded-xl flex items-center gap-0.5 text-[#777773] dark:text-[#ABA9A4] hover:text-[#272725] dark:hover:text-[#EBEBEB]"
        >
          <ChevronLeft className="w-5 h-5" />
          <span className="text-[16px] font-semibold text-[#272725] dark:text-[#EBEBEB]">设置</span>
        </button>
      </header>

      {/* Scrollable Settings Sections */}
      <main className="notion-scroll flex-1 px-4 sm:px-6 py-5">
        <div className="max-w-[640px] mx-auto space-y-7 pb-12">
          {/* 1. Theme & Appearance */}
          <section aria-label="外观与主题">
            <h2 className="text-[13.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-2.5 px-1">
              外观与主题
            </h2>
            <div className="grid grid-cols-3 gap-2 p-1 rounded-2xl bg-[#F4F4F3] dark:bg-[#2B2B29]">
              {[
                { id: 'system' as const, label: '跟随系统', icon: <Monitor className="w-4 h-4" /> },
                { id: 'dark' as const, label: '深色模式', icon: <Moon className="w-4 h-4" /> },
                { id: 'light' as const, label: '浅色模式', icon: <Sun className="w-4 h-4" /> },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onChangeTheme(opt.id)}
                  aria-pressed={theme === opt.id}
                  className={`h-11 rounded-xl flex items-center justify-center gap-1.5 text-[14px] font-medium transition-colors whitespace-nowrap ${
                    theme === opt.id
                      ? 'bg-[#FFFFFF] dark:bg-[#373735] text-[#272725] dark:text-[#EBEBEB] shadow-sm'
                      : 'text-[#777773] dark:text-[#ABA9A4]'
                  }`}
                >
                  {opt.icon}
                  <span>{opt.label}</span>
                </button>
              ))}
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
              密钥全部由服务端环境变量管理，绝不进入前端或日志。选择默认模型并可实时探测各协议连接与能力。
            </p>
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
                      <button
                        type="button"
                        onClick={() => void handleTestProvider(prov.id)}
                        disabled={testingProto === prov.id}
                        className="shrink-0 h-9 px-3 rounded-xl bg-black/[0.06] dark:bg-white/[0.09] text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap hover:bg-black/[0.10] dark:hover:bg-white/[0.14]"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${testingProto === prov.id ? 'animate-spin' : ''}`}
                        />
                        <span>测试连接</span>
                      </button>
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
              用于选区改写、续写、空格唤起的 AI。建议选响应快的模型；编辑器调用会自动关闭深度思考以降低首字延迟。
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
                    包含原始 JSON、Markdown 与版本快照
                  </div>
                </div>
              </a>
            </div>
          </section>

          {/* 5. Trash (Soft-deleted pages with restore & explicit confirmed delete) */}
          <section aria-label="回收站">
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
          </section>
        </div>
      </main>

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
