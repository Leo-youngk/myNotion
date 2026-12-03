import { PAGE_SYMBOL_GROUPS, formatPageSymbol, parsePageSymbol } from '../lib/pageSymbols';
import { PageIcon } from './PageIcon';
export function PageIconPicker({ value, onSelect, onRemove }: { value?: string | null; onSelect: (icon: string) => void; onRemove: () => void }) {
  const current = parsePageSymbol(value);
  return <div className="px-1 pb-2 space-y-4">
    {PAGE_SYMBOL_GROUPS.map((group) => <section key={group.id} aria-label={group.name}>
      <h3 className="px-2 pb-2 text-[11.5px] font-medium tracking-[0.04em] text-[#8F8E8A] dark:text-[#A09F9A]">{group.name}</h3>
      <div className="grid grid-cols-6 gap-1">{group.symbols.map(([id, name]) => <button key={id} type="button" aria-label={`选择${name}图标`} title={name}
        aria-pressed={current?.id === id} data-glass-press="subtle" className="page-symbol-option notion-press h-[50px] rounded-2xl flex items-center justify-center"
        onClick={() => onSelect(formatPageSymbol(id))}><PageIcon icon={formatPageSymbol(id)} size={28} /></button>)}</div>
    </section>)}
    {value && <button type="button" onClick={onRemove} className="w-full h-10 rounded-xl text-[13px] text-[#8F8E8A] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">移除图标</button>}
  </div>;
}
