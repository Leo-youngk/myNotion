import { createElement, memo, type ReactElement } from 'react';
import { PAGE_SYMBOL_ARTWORK, type SymbolSvgNode } from '../lib/pageSymbolArtwork';
import { parsePageSymbol, pageIconText } from '../lib/pageSymbols';
const renderNode = (node: SymbolSvgNode, key: number): ReactElement => createElement(node.tag, { ...node.attrs, key }, node.children?.map(renderNode));
/** One renderer for page metadata across the editor, lists, search, and references. */
export const PageIcon = memo(function PageIcon({ icon, size, className = '' }: {
  icon?: string | null; size?: number | string; className?: string;
}) {
  const symbol = parsePageSymbol(icon);
  if (symbol) return <span role="img" aria-label={`${symbol.name}图标`} className={`page-symbol ${className}`} style={{ width: size ?? '1.25em', height: size ?? '1.25em' }}>
    <svg viewBox="0 0 256 256" width="100%" height="100%" fill="currentColor" aria-hidden="true">{PAGE_SYMBOL_ARTWORK[symbol.id].map(renderNode)}</svg>
  </span>;
  const text = pageIconText(icon);
  if (text) return <span className={`inline-flex shrink-0 items-center justify-center overflow-hidden whitespace-nowrap ${className}`} style={{ width:size ?? '1.25em',height:size ?? '1.25em',fontSize: size ?? '1em', lineHeight: 1 }} aria-hidden="true">{text}</span>;
  return <svg viewBox="0 0 24 24" fill="none" width={size ?? '1.25em'} height={size ?? '1.25em'} className={`inline-block shrink-0 align-middle ${className}`} aria-hidden="true">
    <path d="M6.5 3.75h7.7l4.3 4.3v11.2c0 .55-.45 1-1 1h-11c-.55 0-1-.45-1-1V4.75c0-.55.45-1 1-1Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    <path d="M13.8 4v4.5h4.5M8.5 12h7M8.5 15.5h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
});
