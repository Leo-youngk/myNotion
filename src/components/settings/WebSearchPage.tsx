import React, { useEffect, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type {
  WebSearchMode,
  WebSearchProviderId,
  WebSearchProviderInfo,
  WebSearchSettingsSummary,
} from '../../types/workspace';
import { api } from '../../lib/api';
import { ActionSheet } from '../ActionSheet';
import {
  SettingsField,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsStatus,
} from './ui';

const MODE_OPTIONS: Array<{ id: WebSearchMode; label: string; sublabel: string }> = [
  { id: 'auto', label: '自动联网（推荐）', sublabel: '涉及实时信息、新闻或外部资料时自动搜索' },
  { id: 'force', label: '强制联网', sublabel: '每轮对话都优先获取真实互联网资料' },
  { id: 'deep_research', label: '深度研究', sublabel: '自动拆解问题、多轮搜索、阅读原文并交叉核验' },
  { id: 'off', label: '关闭联网', sublabel: '仅使用模型自身知识与个人工作区笔记' },
];

const ConnectedDot: React.FC<{ configured: boolean }> = ({ configured }) => (
  <span className="inline-flex items-center gap-1.5">
    <span
      aria-hidden="true"
      className={`w-[7px] h-[7px] rounded-full ${configured ? 'bg-[#34C759]' : 'bg-[#AEAEB2] dark:bg-[#636366]'}`}
    />
    <span>{configured ? '已配置' : '未配置'}</span>
  </span>
);

export const WebSearchPage: React.FC<{
  initialSummary?: WebSearchSettingsSummary;
  backLabel: string;
  onBack: () => void;
  onChanged: (summary: WebSearchSettingsSummary) => void;
  onNotify: (msg: string) => void;
}> = ({ initialSummary, backLabel, onBack, onChanged, onNotify }) => {
  const [summary, setSummary] = useState<WebSearchSettingsSummary | null>(initialSummary ?? null);
  const [loading, setLoading] = useState(!initialSummary);
  const [provider, setProvider] = useState<WebSearchProviderId>(initialSummary?.provider ?? 'exa');
  const [defaultMode, setDefaultMode] = useState<WebSearchMode>(initialSummary?.defaultMode ?? 'auto');
  const [dailyBudget, setDailyBudget] = useState<string>(String(initialSummary?.dailySearchBudget ?? 80));
  const [monthlyBudget, setMonthlyBudget] = useState<string>(String(initialSummary?.monthlyBudgetUsd ?? 10));
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const hydrate = (next: WebSearchSettingsSummary) => {
    setSummary(next);
    setProvider(next.provider);
    setDefaultMode(next.defaultMode);
    setDailyBudget(String(next.dailySearchBudget));
    setMonthlyBudget(String(next.monthlyBudgetUsd));
    onChanged(next);
  };

  useEffect(() => {
    let alive = true;
    void api
      .getWebSearchSettings()
      .then((fresh) => {
        if (!alive) return;
        hydrate(fresh);
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const configured = Boolean(summary?.configured);
  const keySource = summary?.keySource ?? 'none';
  const providerList: WebSearchProviderInfo[] = summary?.providers ?? [
    { id: 'exa', name: 'Exa', status: 'supported', configured: false, envVarHint: 'EXA_API_KEY', description: '语义 + 实时搜索与正文提取，适合深度研究' },
    { id: 'tavily', name: 'Tavily', status: 'planned', configured: false, envVarHint: 'TAVILY_API_KEY', description: '面向 Agent 的搜索 API（预留扩展）' },
    { id: 'brave', name: 'Brave Search', status: 'planned', configured: false, envVarHint: 'BRAVE_SEARCH_API_KEY', description: '独立网页与新闻索引（预留扩展）' },
    { id: 'jina', name: 'Jina Reader', status: 'planned', configured: false, envVarHint: 'JINA_API_KEY', description: '网页正文抽取增强（预留扩展）' },
    { id: 'cf_browser', name: 'Cloudflare Browser', status: 'planned', configured: false, envVarHint: 'CF_BROWSER_TOKEN', description: '动态页面渲染抽取（预留扩展）' },
  ];

  const parseBudgets = () => {
    const parsedDaily = Math.max(1, Math.min(5000, Math.round(Number(dailyBudget) || 80)));
    const parsedMonthly = Math.max(0.1, Math.min(1000, Number(monthlyBudget) || 10));
    return { parsedDaily, parsedMonthly };
  };

  const handleSave = async (runTestAfter = false) => {
    if (busy) return;
    setBusy('save');
    setTestResult(null);
    try {
      const { parsedDaily, parsedMonthly } = parseBudgets();
      const payload: Parameters<typeof api.saveWebSearchSettings>[0] = {
        provider,
        defaultMode,
        dailySearchBudget: parsedDaily,
        monthlyBudgetUsd: parsedMonthly,
      };
      if (apiKeyDraft.trim()) {
        payload.apiKey = apiKeyDraft.trim();
      }
      const next = await api.saveWebSearchSettings(payload);
      hydrate(next);
      setApiKeyDraft('');
      setShowKey(false);
      if (runTestAfter && next.configured) {
        const res = await api.testWebSearch({ provider: next.provider });
        setTestResult({
          ok: res.ok,
          text: res.ok ? `${res.message} · ${(res.latencyMs / 1000).toFixed(1)} 秒` : res.message,
        });
      } else {
        onNotify('已保存联网搜索配置');
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '保存失败';
      setTestResult({ ok: false, text: msg });
      onNotify(msg);
    } finally {
      setBusy(null);
    }
  };

  const handleTest = async () => {
    if (busy) return;
    if (!apiKeyDraft.trim() && !configured) {
      setTestResult({ ok: false, text: '尚未填写搜索 API Key，请先配置后再测试。' });
      return;
    }
    setBusy('test');
    setTestResult(null);
    try {
      const res = await api.testWebSearch({
        provider,
        apiKey: apiKeyDraft.trim() || undefined,
      });
      setTestResult({
        ok: res.ok,
        text: res.ok ? `${res.message} · ${(res.latencyMs / 1000).toFixed(1)} 秒` : res.message,
      });
    } catch (error) {
      setTestResult({ ok: false, text: error instanceof Error ? error.message : '测试失败' });
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveKey = async () => {
    if (busy) return;
    setConfirmRemove(false);
    setBusy('remove');
    setTestResult(null);
    try {
      const next = await api.removeWebSearchKey(provider);
      hydrate(next);
      onNotify(next.configured ? '已清除保存的 Key（当前仍使用环境变量 EXA_API_KEY）' : '已移除联网搜索 API Key');
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '移除失败');
    } finally {
      setBusy(null);
    }
  };

  const handleQuickMode = async (nextMode: WebSearchMode) => {
    const prev = defaultMode;
    setDefaultMode(nextMode);
    try {
      const next = await api.saveWebSearchSettings({ defaultMode: nextMode });
      hydrate(next);
    } catch (error) {
      setDefaultMode(prev);
      onNotify(error instanceof Error ? error.message : '切换默认模式失败');
    }
  };

  const usage = summary?.usage;

  return (
    <SettingsPage title="联网搜索" backLabel={backLabel} onBack={onBack}>
      <SettingsGroup
        header="状态"
        footer={
          configured
            ? keySource === 'env'
              ? '当前由服务端环境变量（EXA_API_KEY）提供。联网搜索对所有已连接的模型（OpenAI / Anthropic / Gemini / 兼容接口）统一生效。'
              : 'Key 已加密保存在服务端，不会发送到浏览器。所有已连接模型均可使用联网搜索与原文阅读。'
            : '尚未配置搜索服务 Key。未配置时，日常对话与笔记功能完全正常运行；配置后即可为所有模型开启联网搜索与深度研究。'
        }
      >
        <SettingsRow
          label="服务状态"
          detail={loading ? '读取中…' : <ConnectedDot configured={configured} />}
        />
        <SettingsRow
          label="当前服务"
          detail={providerList.find((c) => c.id === provider)?.name || 'Exa'}
        />
      </SettingsGroup>

      <SettingsGroup header="搜索服务" footer="第一版优先接入 Exa，其余服务已预留统一 Provider 接口。">
        {providerList.map((item) => {
          const supported = item.status === 'supported';
          return (
            <SettingsRow
              key={item.id}
              label={item.name}
              sublabel={item.description}
              detail={supported ? undefined : '即将支持'}
              checked={supported && provider === item.id}
              disabled={!supported}
              onClick={
                supported
                  ? () => {
                      setProvider(item.id);
                      setTestResult(null);
                    }
                  : undefined
              }
            />
          );
        })}
      </SettingsGroup>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave(Boolean(apiKeyDraft.trim()));
        }}
      >
        <SettingsGroup
          header="Exa API Key"
          footer={
            keySource === 'env'
              ? '正在使用服务端环境变量 EXA_API_KEY；在此保存新 Key 会优先使用新 Key。'
              : '在 exa.ai 获取 API Key 并粘贴到此处，仅保存在服务端加密存储中。'
          }
        >
          <SettingsField
            type={showKey ? 'text' : 'password'}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={apiKeyDraft}
            onChange={(e) => setApiKeyDraft(e.target.value)}
            placeholder={
              configured
                ? keySource === 'env'
                  ? '已由环境变量提供，输入新 Key 可覆盖'
                  : '已保存，输入新 Key 可替换'
                : '粘贴 Exa API Key'
            }
            aria-label="联网搜索 API Key"
            trailing={
              apiKeyDraft.trim() ? (
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? '隐藏 Key' : '显示 Key'}
                  className="shrink-0 w-10 h-10 flex items-center justify-center rounded-full text-[#8A8A8E] dark:text-[#8D8D93]"
                >
                  {showKey ? <EyeOff className="w-[18px] h-[18px]" /> : <Eye className="w-[18px] h-[18px]" />}
                </button>
              ) : null
            }
          />
          <SettingsRow
            label={busy === 'save' ? '正在保存…' : apiKeyDraft.trim() ? '保存并测试连接' : '保存预算与设置'}
            tone="tint"
            disabled={busy !== null}
            onClick={() => void handleSave(Boolean(apiKeyDraft.trim()))}
          />
          <SettingsRow
            label={busy === 'test' ? '正在测试连接…' : '测试连接'}
            tone="tint"
            disabled={busy !== null || (!configured && !apiKeyDraft.trim())}
            onClick={() => void handleTest()}
          />
          {testResult && <SettingsStatus ok={testResult.ok}>{testResult.text}</SettingsStatus>}
        </SettingsGroup>
      </form>

      <SettingsGroup
        header="默认联网模式"
        footer="项目和单次对话均可覆盖默认模式。联网读取权限与笔记写入权限完全独立（只读对话也可以联网查阅资料）。"
      >
        {MODE_OPTIONS.map((opt) => (
          <SettingsRow
            key={opt.id}
            label={opt.label}
            sublabel={opt.sublabel}
            checked={defaultMode === opt.id}
            onClick={() => void handleQuickMode(opt.id)}
          />
        ))}
      </SettingsGroup>

      <SettingsGroup
        header="预算与用量"
        footer="达到每日搜索上限或月度预算后会自动暂停外部搜索调用，防止意外超支。"
      >
        <div className="flex items-center justify-between gap-3 px-4 min-h-[46px] md:min-h-[40px]">
          <label htmlFor="ws-daily-budget" className="text-[16px] md:text-[15px] text-[#191919] dark:text-[#EBEBEB]">
            每日搜索上限（次）
          </label>
          <input
            id="ws-daily-budget"
            type="number"
            min={1}
            max={5000}
            value={dailyBudget}
            onChange={(e) => setDailyBudget(e.target.value)}
            onBlur={() => void handleSave(false)}
            className="w-24 text-right bg-transparent text-[16px] md:text-[15px] tabular-nums text-[#8A8A8E] dark:text-[#EBEBEB] focus:outline-none"
          />
        </div>
        <div className="flex items-center justify-between gap-3 px-4 min-h-[46px] md:min-h-[40px]">
          <label htmlFor="ws-monthly-budget" className="text-[16px] md:text-[15px] text-[#191919] dark:text-[#EBEBEB]">
            月度预估上限（USD）
          </label>
          <input
            id="ws-monthly-budget"
            type="number"
            min={0.1}
            max={1000}
            step={0.5}
            value={monthlyBudget}
            onChange={(e) => setMonthlyBudget(e.target.value)}
            onBlur={() => void handleSave(false)}
            className="w-24 text-right bg-transparent text-[16px] md:text-[15px] tabular-nums text-[#8A8A8E] dark:text-[#EBEBEB] focus:outline-none"
          />
        </div>
        {usage && (
          <>
            <SettingsRow
              label={`今日用量（${usage.date}）`}
              detail={`${usage.searchesToday} 次搜索 · ${usage.fetchesToday} 次读原文`}
            />
            <SettingsRow
              label={`本月累计（${usage.month}）`}
              detail={`${usage.totalSearches} 次累计搜索 · 约 $${usage.estimatedCostMonthUsd.toFixed(3)}`}
            />
          </>
        )}
      </SettingsGroup>

      {keySource === 'vault' && (
        <SettingsGroup>
          <SettingsRow
            label={busy === 'remove' ? '正在移除…' : '清除已保存的 API Key'}
            tone="destructive"
            center
            disabled={busy !== null}
            onClick={() => setConfirmRemove(true)}
          />
        </SettingsGroup>
      )}

      <ActionSheet open={confirmRemove} title="清除 API Key" onClose={() => setConfirmRemove(false)}>
        <div className="px-2 pb-2 space-y-2">
          <p className="px-2 pt-1 text-[14.5px] leading-[1.55] text-[#3A3A3C] dark:text-[#D1D1D6]">
            清除后，联网搜索将恢复为未配置状态，日常对话与笔记不受影响。
          </p>
          <button
            type="button"
            onClick={() => void handleRemoveKey()}
            className="w-full h-12 rounded-xl bg-[#FF3B30] text-white text-[16px] font-semibold"
          >
            确认清除
          </button>
          <button
            type="button"
            onClick={() => setConfirmRemove(false)}
            className="w-full h-12 rounded-xl bg-black/[0.05] dark:bg-white/[0.08] text-[16px] text-[#191919] dark:text-[#EBEBEB]"
          >
            取消
          </button>
        </div>
      </ActionSheet>
    </SettingsPage>
  );
};
