import React, { useCallback, useEffect, useState } from 'react';
import { BarChart3, RefreshCw } from 'lucide-react';
import type { AiTelemetrySummary } from '../../types/workspace';
import { api } from '../../lib/api';
import { SettingsEmpty, SettingsGroup, SettingsPage, SettingsRow } from './ui';

interface CostObservabilityPageProps {
  backLabel: string;
  onBack: () => void;
  onNotify: (msg: string) => void;
}

const formatInt = (n: number) => Math.round(n).toLocaleString('en-US');

const formatUsd = (n: number): string => {
  if (n <= 0) return '$0.0000';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 10) return `$${n.toFixed(3)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const formatPct = (rate: number) => `${(rate * 100).toFixed(1)}%`;

const kindLabel: Record<'chat' | 'inline' | 'compact' | 'test', string> = {
  chat: '对话助手',
  inline: '编辑器写作',
  compact: '手动整理',
  test: '连接测试',
};

export const CostObservabilityPage: React.FC<CostObservabilityPageProps> = ({ backLabel, onBack, onNotify }) => {
  const [data, setData] = useState<AiTelemetrySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.getAiTelemetry());
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '加载用量数据失败');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      const fresh = await api.resetAiTelemetry();
      setData(fresh);
      onNotify('已清空用量统计');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '重置失败');
    } finally {
      setResetting(false);
    }
  };

  const totals = data?.totals;

  return (
    <SettingsPage
      title="用量与成本"
      backLabel={backLabel}
      onBack={onBack}
      trailing={
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          aria-label="刷新用量统计"
          className="notion-press h-9 w-9 rounded-xl inline-flex items-center justify-center text-[#2383E2] dark:text-[#4C9EEB] disabled:opacity-40"
        >
          <RefreshCw className={`w-[18px] h-[18px] ${loading ? 'animate-spin' : ''}`} strokeWidth={2.1} />
        </button>
      }
    >
      <p className="px-4 pb-3 text-xs text-[#787774]">Token 优先取供应商回传；费用与节省按内置参考价估算，实际以供应商账单为准。</p>
      {!loading && (!totals || totals.requests === 0) ? (
        <SettingsEmpty icon={<BarChart3 className="w-10 h-10" strokeWidth={1.6} />} title="暂无 AI 用量记录">
          发起对话、编辑器 AI 改写或本地快捷指令后，这里会统计 Token、缓存命中率、模型调用次数与预估费用。
        </SettingsEmpty>
      ) : totals ? (
        <>
          <SettingsGroup
            header="实时费用与效率"
            footer={
              totals.costReductionFactor > 1
                ? `对比未优化基线估算节省 ${formatUsd(totals.savingsUsd)}（成本下降 ${totals.costReductionFactor.toFixed(1)}×）。Token 优先使用供应商回执，缺失时标为估算。`
                : '所有 Token、缓存读取与推理计数均优先记录上游模型接口真实回执。'
            }
          >
            <SettingsRow label="累计预估 API 费用" detail={<span className="tabular-nums font-medium">{formatUsd(totals.costUsd)}</span>} />
            <SettingsRow
              label="按 100 万次/天折算"
              sublabel={totals.projectedBaselineDailyAt1MUsd > 0 ? `基线估算 ${formatUsd(totals.projectedBaselineDailyAt1MUsd)}/天` : undefined}
              detail={<span className="tabular-nums font-medium">{formatUsd(totals.projectedDailyAt1MUsd)}/天</span>}
            />
            <SettingsRow
              label="零模型调用直达率"
              sublabel={`本地直达 ${formatInt(totals.fastPathHits)} 次 · 缓存命中 ${formatInt(totals.responseCacheHits)} 次`}
              detail={<span className="tabular-nums">{formatPct(totals.zeroCallRate)}</span>}
            />
            <SettingsRow
              label="KV 提示缓存命中率"
              sublabel={`缓存读 ${formatInt(totals.cachedTokens)} · 未命中 ${formatInt(totals.uncachedInputTokens)}`}
              detail={<span className="tabular-nums">{formatPct(totals.cacheHitRate)}</span>}
            />
          </SettingsGroup>

          <SettingsGroup header="调用与 Token 明细">
            <SettingsRow
              label="请求数 / 模型调用次数"
              sublabel={`共避免 ${formatInt(totals.callsAvoided)} 次模型往返 · 工具执行 ${formatInt(totals.toolCalls)} 次`}
              detail={<span className="tabular-nums">{formatInt(totals.requests)} / {formatInt(totals.modelCalls)}</span>}
            />
            <SettingsRow
              label="输入 Token（总计 / 缓存写入）"
              detail={<span className="tabular-nums">{formatInt(totals.inputTokens)} / {formatInt(totals.cacheWriteTokens)}</span>}
            />
            <SettingsRow
              label="输出 Token（含推理思考）"
              sublabel={totals.reasoningTokens > 0 ? `其中隐藏推理 ${formatInt(totals.reasoningTokens)} Token` : undefined}
              detail={<span className="tabular-nums">{formatInt(totals.outputTokens)}</span>}
            />
          </SettingsGroup>

          {data.byModel.length > 0 && (
            <SettingsGroup header="按模型分布">
              {data.byModel.map((bucket) => (
                <SettingsRow
                  key={bucket.modelRef}
                  label={bucket.modelRef}
                  sublabel={`${formatInt(bucket.requests)} 次请求 · ${formatInt(bucket.modelCalls)} 次调用 · 缓存 ${formatPct(bucket.cacheHitRate)}`}
                  detail={<span className="tabular-nums">{formatUsd(bucket.costUsd)}</span>}
                />
              ))}
            </SettingsGroup>
          )}

          {data.recent.length > 0 && (
            <SettingsGroup header="最近请求">
              {data.recent.slice(0, 12).map((item) => (
                <SettingsRow
                  key={item.id}
                  label={
                    item.fastPath
                      ? `${kindLabel[item.kind]} · 本地直达`
                      : item.responseCacheHit
                        ? `${kindLabel[item.kind]} · 命中结果缓存`
                        : `${kindLabel[item.kind]} · ${item.modelCalls} 次调用`
                  }
                  sublabel={
                    item.modelCalls === 0
                      ? `${item.modelRef} · 0 Token`
                      : `${item.modelRef} · 入 ${formatInt(item.inputTokens)}（缓 ${formatInt(item.cachedTokens)}）· 出 ${formatInt(item.outputTokens)}`
                  }
                  detail={<span className="tabular-nums">{formatUsd(item.costUsd)}</span>}
                />
              ))}
            </SettingsGroup>
          )}

          <SettingsGroup>
            <SettingsRow
              label={resetting ? '正在重置…' : '清空统计记录'}
              tone="destructive"
              center
              disabled={resetting}
              onClick={() => void handleReset()}
            />
          </SettingsGroup>
        </>
      ) : null}
    </SettingsPage>
  );
};
