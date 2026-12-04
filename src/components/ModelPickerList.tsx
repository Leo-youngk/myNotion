import React, { useId, useMemo, useState } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import type { ProviderMetadata } from '../types/workspace';
import { buildModelIndex, filterModelGroups, visibleModels } from '../lib/modelGroups';
import { ModelIcon } from './ModelIcon';
import { modelDisplayLabel } from '../lib/providerDisplay';

const PAGE_SIZE = 40;

export function ModelPickerList({ providers, value, onChange, includeUnconfigured = false }: {
  providers: readonly ProviderMetadata[];
  value: string;
  onChange: (modelRef: string) => void;
  includeUnconfigured?: boolean;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [searchExpanded, setSearchExpanded] = useState<{ query: string; values: Record<string, boolean> }>({ query: '', values: {} });
  const [limits, setLimits] = useState<Record<string, { query: string; count: number }>>({});
  const index = useMemo(() => buildModelIndex(providers, includeUnconfigured), [providers, includeUnconfigured]);
  const groups = useMemo(() => filterModelGroups(index, query), [index, query]);
  const search = query.trim();
  const selectedGroup = index.find((group) => group.provider.configured && group.entries.some(({ model }) => model.id === value));
  const selected = selectedGroup?.entries.find(({ model }) => model.id === value)?.model;

  return (
    <div data-model-picker="" className="space-y-3">
      <div className="relative flex items-center rounded-xl bg-black/[0.045] dark:bg-white/[0.07]">
        <Search aria-hidden="true" className="absolute left-3 w-[17px] h-[17px] text-[#8A8A8E] pointer-events-none" />
        <input
          type="search" aria-label="搜索模型或平台" placeholder="搜索模型或平台"
          value={query} onChange={(event) => setQuery(event.target.value)}
          autoComplete="off" autoCorrect="off" spellCheck={false}
          className="w-full h-11 pl-9 pr-10 bg-transparent rounded-xl outline-none text-[16px] placeholder:text-[#8A8A8E] [&::-webkit-search-cancel-button]:hidden"
        />
        {query && <button type="button" aria-label="清除模型搜索" onClick={() => setQuery('')}
          className="absolute right-1 w-9 h-9 flex items-center justify-center rounded-full text-[#8A8A8E] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">
          <X className="w-4 h-4" />
        </button>}
      </div>
      {selected && <p className="px-1 text-[12px] text-[#787774] dark:text-[#9B9A97] break-words">
        当前：{modelDisplayLabel(selected)} · {selectedGroup!.name}
      </p>}
      <div className="space-y-2.5" role="radiogroup" aria-label="可用模型">
        {groups.map((group, groupIndex) => {
          const providerId = group.provider.id;
          const active = group.provider.configured ? group.models.find((model) => model.id === value) : undefined;
          const open = search
            ? (searchExpanded.query === search ? searchExpanded.values[providerId] : undefined) ?? true
            : expanded[providerId] ?? (selectedGroup?.provider.id === providerId || index.length === 1);
          const limit = limits[providerId]?.query === search ? limits[providerId].count : PAGE_SIZE;
          const visible = open ? visibleModels(group.models, value, limit) : { models: [], remaining: 0 };
          const panelId = `${id}-models-${groupIndex}`;
          const toggle = () => {
            if (search) setSearchExpanded((previous) => ({ query: search, values: { ...(previous.query === search ? previous.values : {}), [providerId]: !open } }));
            else setExpanded((previous) => ({ ...previous, [providerId]: !open }));
          };
          return (
            <section key={providerId} className="overflow-hidden rounded-xl bg-white dark:bg-[#1C1C1E] border border-black/[0.06] dark:border-white/[0.08]">
              <button type="button" onClick={toggle} aria-expanded={open} aria-controls={panelId}
                aria-label={`${open ? '收起' : '展开'}${group.name}模型`}
                className="notion-press w-full min-h-12 px-3 py-2.5 flex items-center gap-2.5 text-left hover:bg-black/[0.025] dark:hover:bg-white/[0.035]">
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold truncate">{group.name}</div>
                  {!open && active && <div className="mt-0.5 text-[12px] text-[#787774] dark:text-[#9B9A97] truncate">{modelDisplayLabel(active)}</div>}
                </div>
                <span className="text-[12px] tabular-nums text-[#8A8A8E]">{search ? `${group.models.length} / ${group.total}` : group.total}</span>
                {active && <Check aria-label="包含当前模型" className="w-3.5 h-3.5 shrink-0 text-[#2383E2]" />}
                <ChevronDown aria-hidden="true" className={`w-4 h-4 shrink-0 text-[#8A8A8E] transition-transform duration-150 ${open ? '' : '-rotate-90'}`} />
              </button>
              <div id={panelId} hidden={!open}>
                {visible.models.map((model) => {
                  const checked = group.provider.configured && model.id === value;
                  return <button key={model.id} type="button" role="radio" aria-checked={checked}
                    data-model-ref={model.id}
                    disabled={!group.provider.configured}
                    onClick={() => onChange(model.id)} title={modelDisplayLabel(model)}
                    className={`notion-press w-full min-h-11 px-3 py-2.5 flex items-center gap-2 text-left border-t border-black/[0.045] dark:border-white/[0.06] transition-colors duration-120 disabled:opacity-40 ${checked ? 'bg-black/[0.045] dark:bg-white/[0.08]' : 'hover:bg-black/[0.025] dark:hover:bg-white/[0.035]'}`}>
                    <ModelIcon model={model} size={20} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-medium break-all">{modelDisplayLabel(model)}</div>
                      {modelDisplayLabel(model) !== model.modelName && <div className="text-[12px] text-[#8A8A8E] break-all">{model.modelName}</div>}
                      {!model.capabilities.tools && <div className="text-[12px] text-[#8A8A8E]">仅聊天</div>}
                    </div>
                    <Check aria-hidden="true" className={`w-4 h-4 shrink-0 text-[#2383E2] transition-opacity duration-120 ${checked ? 'opacity-100' : 'opacity-0'}`} />
                  </button>;
                })}
                {visible.remaining > 0 && <button type="button" className="notion-press w-full min-h-11 border-t border-black/[0.045] dark:border-white/[0.06] text-[13px] text-[#2383E2]"
                  onClick={() => setLimits((previous) => ({ ...previous, [providerId]: { query: search, count: limit + PAGE_SIZE } }))}>
                  显示更多模型（还剩 {visible.remaining} 个）
                </button>}
              </div>
            </section>
          );
        })}
      </div>
      {!groups.length && <p role="status" className="px-2 py-6 text-center text-[14px] text-[#787774] dark:text-[#9B9A97]">
        {search ? '没有匹配的模型，试试模型名或平台名' : '暂无可用模型'}
      </p>}
    </div>
  );
}
