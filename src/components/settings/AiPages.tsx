import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { ProviderMetadata } from '../../types/workspace';
import { api } from '../../lib/api';
import {
  describeTestOutcome,
  friendlyProviderError,
  modelDisplayLabel,
  providerBlurb,
  providerDisplayName,
  providerKeySource,
  providerNeedsEndpoint,
  sortProvidersForDisplay,
  type ProviderTestOutcome,
} from '../../lib/providerDisplay';
import { ActionSheet } from '../ActionSheet';
import {
  SettingsField,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsStatus,
  SettingsTextArea,
} from './ui';

type SaveResponse = { providers: ProviderMetadata[]; test?: ProviderTestOutcome | null };

const ConnectedDot: React.FC = () => (
  <span className="inline-flex items-center gap-1.5">
    <span aria-hidden="true" className="w-[7px] h-[7px] rounded-full bg-[#34C759]" />
    <span>已连接</span>
  </span>
);

// ---------------------------------------------------------------------------------------------
// AI 服务 list
// ---------------------------------------------------------------------------------------------

export const AiServicesListPage: React.FC<{
  providers: ProviderMetadata[];
  backLabel: string;
  onBack: () => void;
  onOpenService: (id: string) => void;
}> = ({ providers, backLabel, onBack, onOpenService }) => {
  const sorted = sortProvidersForDisplay(providers);
  const connected = sorted.filter((p) => p.configured);
  const available = sorted.filter((p) => !p.configured);
  return (
    <SettingsPage title="AI 服务" backLabel={backLabel} onBack={onBack}>
      {connected.length > 0 && (
        <SettingsGroup header="已连接">
          {connected.map((p) => (
            <SettingsRow key={p.id} label={providerDisplayName(p)} detail={<ConnectedDot />} chevron onClick={() => onOpenService(p.id)} />
          ))}
        </SettingsGroup>
      )}
      <SettingsGroup
        header={connected.length > 0 ? '添加服务' : '选择一个服务开始'}
        footer="Key 加密保存在你的服务器上，不会发到手机。"
      >
        {available.map((p) => (
          <SettingsRow
            key={p.id}
            label={providerDisplayName(p)}
            sublabel={providerBlurb(p.id) || undefined}
            chevron
            onClick={() => onOpenService(p.id)}
          />
        ))}
      </SettingsGroup>
    </SettingsPage>
  );
};

// ---------------------------------------------------------------------------------------------
// Per-service detail
// ---------------------------------------------------------------------------------------------

export const AiServiceDetailPage: React.FC<{
  provider: ProviderMetadata;
  defaultModelRef: string;
  fastModelRef: string;
  envProviderIds: ReadonlySet<string>;
  onBack: () => void;
  onOpenAdvanced: () => void;
  onProvidersChanged: (providers: ProviderMetadata[]) => void;
  onChangeDefaultModel: (modelRef: string) => void;
  onChangeFastModel: (modelRef: string) => void;
  onLearnEnvProvider: (id: string) => void;
  onRemoved: () => void;
  onNotify: (msg: string) => void;
}> = ({
  provider,
  defaultModelRef,
  fastModelRef,
  envProviderIds,
  onBack,
  onOpenAdvanced,
  onProvidersChanged,
  onChangeDefaultModel,
  onChangeFastModel,
  onLearnEnvProvider,
  onRemoved,
  onNotify,
}) => {
  const name = providerDisplayName(provider);
  const needsEndpoint = providerNeedsEndpoint(provider);
  const keySource = providerKeySource(provider, envProviderIds);
  const [keyDraft, setKeyDraft] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState(() =>
    needsEndpoint && provider.baseUrlDisplay.startsWith('https://') ? provider.baseUrlDisplay : '',
  );
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const hasKeyDraft = keyDraft.trim().length > 0;
  const canTest = hasKeyDraft || provider.configured;
  const testModelRef = defaultModelRef.startsWith(provider.id + ':') ? defaultModelRef : undefined;

  const saveAndTest = async () => {
    if (busy || !canTest) return;
    setBusy('save');
    setResult(null);
    try {
      let outcome: ProviderTestOutcome | null | undefined;
      if (hasKeyDraft || (needsEndpoint && endpointDraft.trim())) {
        const payload: Record<string, unknown> = {};
        if (hasKeyDraft) payload.apiKey = keyDraft.trim();
        if (needsEndpoint) payload.endpoint = endpointDraft.trim();
        const saved = (await api.saveProvider(provider.id, payload)) as SaveResponse;
        onProvidersChanged(saved.providers);
        setKeyDraft('');
        setShowKey(false);
        outcome = saved.test;
      }
      if (!outcome) outcome = await api.testProvider(provider.id, testModelRef);
      setResult({ ok: outcome.ok, text: describeTestOutcome(outcome) });
    } catch (error) {
      setResult({ ok: false, text: friendlyProviderError(error instanceof Error ? error.message : '') });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (busy) return;
    setConfirmRemove(false);
    setBusy('remove');
    try {
      const res = await api.deleteProvider(provider.id);
      onProvidersChanged(res.providers);
      const after = res.providers.find((p) => p.id === provider.id);
      if (after?.configured) {
        onLearnEnvProvider(provider.id);
        onNotify('这个服务由服务器环境变量提供，不能在这里移除');
        return;
      }
      if (defaultModelRef.startsWith(provider.id + ':')) onChangeDefaultModel('');
      if (fastModelRef.startsWith(provider.id + ':')) onChangeFastModel('');
      onNotify('已移除 ' + name);
      onRemoved();
    } catch (error) {
      onNotify(friendlyProviderError(error instanceof Error ? error.message : '移除失败'));
    } finally {
      setBusy(null);
    }
  };

  const keyPlaceholder = provider.configured
    ? keySource === 'env'
      ? '已由服务器提供，可在此替换'
      : '已保存，输入新 Key 可替换'
    : '粘贴 API Key';

  return (
    <SettingsPage title={name} backLabel="AI 服务" onBack={onBack}>
      {provider.configured && (
        <SettingsGroup header="状态" footer={keySource === 'env' ? '由服务器环境变量提供。' : undefined}>
          <SettingsRow
            label="连接"
            detail={
              result && !result.ok ? (
                <span className="text-[#C4610F] dark:text-[#F0A045]">未通过测试</span>
              ) : (
                <ConnectedDot />
              )
            }
          />
        </SettingsGroup>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void saveAndTest();
        }}
      >
        <SettingsGroup
          header="API Key"
          footer={
            keySource === 'env'
              ? '现在使用的是服务器环境变量里的 Key。在这里保存新 Key 后会优先使用新 Key。'
              : provider.configured
                ? 'Key 加密保存在你的服务器上，不会发到手机。'
                : `在 ${name} 官网创建 API Key，复制后粘贴到这里。Key 加密保存在你的服务器上。`
          }
        >
          {needsEndpoint && (
            <SettingsField
              key="endpoint"
              type="url"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={endpointDraft}
              onChange={(event) => setEndpointDraft(event.target.value)}
              placeholder="接口地址，例如 https://…/v1"
              aria-label="接口地址"
            />
          )}
          <SettingsField
            key="key"
            type={showKey ? 'text' : 'password'}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
            placeholder={keyPlaceholder}
            aria-label="API Key"
            trailing={
              hasKeyDraft ? (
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
          {/* Disabled until a key is typed or saved, so there is never a "test" without a key (B10). */}
          <SettingsRow
            key="save"
            label={busy === 'save' ? (hasKeyDraft ? '正在保存并测试…' : '正在测试…') : hasKeyDraft || !provider.configured ? '保存并测试' : '测试连接'}
            tone="tint"
            disabled={busy !== null || !canTest}
            onClick={() => void saveAndTest()}
          />
          {result && (
            <SettingsStatus key="result" ok={result.ok}>
              {result.text}
            </SettingsStatus>
          )}
        </SettingsGroup>
      </form>

      <SettingsGroup
        header="可用模型"
        footer={provider.configured ? '轻点一个模型，把它设为对话默认模型。' : '连接后就能使用这些模型。'}
      >
        {provider.models.map((model) => (
          <SettingsRow
            key={model.id}
            label={modelDisplayLabel(model)}
            checked={provider.configured && model.id === defaultModelRef}
            disabled={!provider.configured}
            onClick={provider.configured ? () => onChangeDefaultModel(model.id) : undefined}
            role="radio"
            ariaChecked={model.id === defaultModelRef}
          />
        ))}
      </SettingsGroup>

      <SettingsGroup>
        <SettingsRow label="高级" chevron onClick={onOpenAdvanced} />
      </SettingsGroup>

      {provider.configured && keySource !== 'env' && (
        <SettingsGroup>
          <SettingsRow
            label={busy === 'remove' ? '正在移除…' : '移除此服务'}
            tone="destructive"
            center
            disabled={busy !== null}
            onClick={() => setConfirmRemove(true)}
          />
        </SettingsGroup>
      )}

      <ActionSheet open={confirmRemove} title={`移除 ${name}？`} onClose={() => setConfirmRemove(false)}>
        <div className="px-2 pb-2 space-y-2">
          <p className="px-2 pt-1 text-[14.5px] leading-[1.5] text-[#6D6D72] dark:text-[#8D8D93]">
            会删除保存在服务器上的 Key。之后使用这个服务的模型会改为“自动”。
          </p>
          <button
            type="button"
            onClick={() => void remove()}
            className="w-full h-12 rounded-xl bg-[#FF3B30] text-white text-[16px] font-semibold"
          >
            移除此服务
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

// ---------------------------------------------------------------------------------------------
// Per-service advanced: endpoint, manual model ids, re-discover
// ---------------------------------------------------------------------------------------------

export const AiServiceAdvancedPage: React.FC<{
  provider: ProviderMetadata;
  onBack: () => void;
  onProvidersChanged: (providers: ProviderMetadata[]) => void;
  onNotify: (msg: string) => void;
}> = ({ provider, onBack, onProvidersChanged, onNotify }) => {
  const [endpoint, setEndpoint] = useState(() => (provider.baseUrlDisplay.startsWith('https://') ? provider.baseUrlDisplay : ''));
  const [models, setModels] = useState(() => provider.models.map((m) => m.modelName).join('\n'));
  const [busy, setBusy] = useState<'save' | 'discover' | null>(null);
  const [error, setError] = useState('');

  const initialEndpoint = provider.baseUrlDisplay.startsWith('https://') ? provider.baseUrlDisplay : '';
  const initialModels = provider.models.map((m) => m.modelName).join('\n');
  const dirty = endpoint.trim() !== initialEndpoint || models.trim() !== initialModels.trim();

  const parseModels = (value: string) => value.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean);

  const save = async () => {
    if (busy) return;
    setBusy('save');
    setError('');
    try {
      const saved = await api.saveProvider(provider.id, { endpoint: endpoint.trim(), models: parseModels(models) });
      onProvidersChanged(saved.providers);
      onNotify('已保存');
    } catch (err) {
      setError(friendlyProviderError(err instanceof Error ? err.message : '保存失败'));
    } finally {
      setBusy(null);
    }
  };

  const discover = async () => {
    if (busy) return;
    setBusy('discover');
    setError('');
    try {
      const { models: found } = await api.discoverModels(provider.id);
      if (!found.length) throw new Error('这个服务没有返回模型列表，可以手动填写模型 ID');
      const saved = await api.saveProvider(provider.id, { models: found });
      onProvidersChanged(saved.providers);
      setModels(found.join('\n'));
      onNotify(`已获取 ${found.length} 个模型`);
    } catch (err) {
      setError(friendlyProviderError(err instanceof Error ? err.message : '获取失败'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsPage title="高级" backLabel={providerDisplayName(provider)} onBack={onBack}>
      <SettingsGroup header="接口地址" footer="一般不用改。留空会使用默认地址。">
        <SettingsField
          type="url"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={endpoint}
          onChange={(event) => setEndpoint(event.target.value)}
          placeholder="默认地址"
          aria-label="接口地址"
        />
      </SettingsGroup>

      <SettingsGroup header="模型 ID" footer="每行一个，用服务商文档里的模型 ID。">
        <SettingsTextArea
          rows={5}
          value={models}
          onChange={(event) => setModels(event.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label="手动填写模型 ID"
          placeholder="例如 deepseek-chat"
        />
      </SettingsGroup>

      <SettingsGroup footer={error ? <span className="text-[#E5372B] dark:text-[#FF5A4F]">{error}</span> : undefined}>
        <SettingsRow label={busy === 'save' ? '正在保存…' : '保存'} tone="tint" disabled={!dirty || busy !== null} onClick={() => void save()} />
        <SettingsRow
          label={busy === 'discover' ? '正在获取…' : '重新获取模型列表'}
          tone="tint"
          disabled={!provider.configured || busy !== null}
          onClick={() => void discover()}
        />
      </SettingsGroup>
    </SettingsPage>
  );
};

// ---------------------------------------------------------------------------------------------
// Model pickers (对话默认模型 / 写作助手模型)
// ---------------------------------------------------------------------------------------------

export const ModelPickerPage: React.FC<{
  title: string;
  backLabel: string;
  providers: ProviderMetadata[];
  value: string;
  emptyLabel: string;
  emptyFooter: string;
  footer?: string;
  onBack: () => void;
  onChange: (modelRef: string) => void;
  onOpenServices: () => void;
}> = ({ title, backLabel, providers, value, emptyLabel, emptyFooter, footer, onBack, onChange, onOpenServices }) => {
  const connected = sortProvidersForDisplay(providers.filter((p) => p.configured && p.models.length > 0));
  const valueIsConnected = connected.some((p) => p.models.some((m) => m.id === value));
  return (
    <SettingsPage title={title} backLabel={backLabel} onBack={onBack}>
      <SettingsGroup
        footer={
          value && !valueIsConnected
            ? '之前选的模型所在的服务还没连接，请重新选择。'
            : emptyFooter
        }
      >
        <SettingsRow label={emptyLabel} checked={!value} role="radio" ariaChecked={!value} onClick={() => onChange('')} />
      </SettingsGroup>
      {connected.length === 0 ? (
        <SettingsGroup footer="连接一个 AI 服务后，就能在这里选择模型。">
          <SettingsRow label="连接 AI 服务" tone="tint" chevron onClick={onOpenServices} />
        </SettingsGroup>
      ) : (
        connected.map((provider, index) => (
          <SettingsGroup
            key={provider.id}
            header={providerDisplayName(provider)}
            footer={index === connected.length - 1 ? footer : undefined}
          >
            {provider.models.map((model) => (
              <SettingsRow
                key={model.id}
                label={modelDisplayLabel(model)}
                checked={model.id === value}
                role="radio"
                ariaChecked={model.id === value}
                onClick={() => onChange(model.id)}
              />
            ))}
          </SettingsGroup>
        ))
      )}
    </SettingsPage>
  );
};
