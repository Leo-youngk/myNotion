import React, { memo, lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  FileInput,
  Flame,
  Info,
  Lightbulb,
  Sparkles,
  WrapText,
  X,
} from 'lucide-react';
import { sanitizeHref } from '../lib/workspaceLogic';
import { UiStreamingContext } from '../lib/generatedUiContext';
import { classifyImageSource } from '../lib/shellImagePolicy';
import { createLazyModule, type LazyModule } from '../lib/shellLazyModule';
import { ResponsiveTable } from './ResponsiveTable';
const GeneratedUi = lazy(() => import('./GeneratedUi'));
import { StreamingMarkdownBlocks } from '../lib/markdownBlocks';
import { useSmoothStreamingText } from '../hooks/useSmoothStreamingText';
import {
  formatCodeLanguage,
  parseCalloutHeader,
  selectMarkdownPluginTier,
  stabilizeStreamingMarkdown,
  type CalloutKind,
} from '../lib/markdownEnhance';
import { NotionPageIcon } from './NotionIcons';

interface MarkdownProps {
  text: string;
  className?: string;
  /** Called for [[pageId|Title]] workspace links. */
  onOpenPage?: (pageId: string) => void;
  /** Optional callback to insert a code block or snippet directly into the current Notion page. */
  onInsert?: (markdown: string) => void;
}

interface StreamingMarkdownProps extends MarkdownProps {
  /** When false, renders the finalized blocks in the exact same wrapper (zero remount / layout jump). */
  streaming?: boolean;
}

type PluginList = React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'];
type RemarkList = React.ComponentProps<typeof ReactMarkdown>['remarkPlugins'];

// Parse CJK quote/punctuation boundaries natively; do not rewrite or strip the source text.
const REMARK_PLAIN: RemarkList = [remarkGfm, remarkCjkFriendly];
const NO_REHYPE: PluginList = [];

// KaTeX and highlight.js are 140 KB gzip together and most replies need neither: they load on first use.
// Until a chunk arrives the block renders without it (formulas as source text, code unhighlighted).
const mathPlugins: LazyModule<{ remark: RemarkList; rehype: PluginList }> = createLazyModule(
  () => import('../lib/shellMathPlugins'),
  (m) => ({ remark: [...(REMARK_PLAIN as unknown[]), m.remarkMath] as RemarkList, rehype: m.rehypeMath as unknown as PluginList }),
);
const codePlugins: LazyModule<{ rehype: PluginList }> = createLazyModule(
  () => import('../lib/shellCodePlugins'),
  (m) => ({ rehype: m.rehypeCode as unknown as PluginList }),
);

/** Loads the math and code renderers ahead of need (idle warm-up), so the first formula renders formatted. */
export function warmMarkdownPlugins(): Promise<unknown> {
  return Promise.allSettled([mathPlugins.load(), codePlugins.load()]);
}

/** Returns the loaded module once available (re-rendering the caller when it arrives); starts the fetch when `needed`. */
function useLazyPlugins<T>(module: LazyModule<T>, needed: boolean): T | null {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const value = module.get();
  useEffect(() => {
    if (!needed || value) return;
    let alive = true;
    module.load().then(() => { if (alive) rerender(); }, () => { /* keeps the plain rendering; the next mount retries */ });
    return () => { alive = false; };
  }, [module, needed, value]);
  return needed ? value : null;
}

const COLLAPSE_LINE_THRESHOLD = 18;

const MENTION_RE = /\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g;

function replaceMentionsOutsideInlineCodeAndMath(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '`') {
      let ticks = 1;
      while (segment[i + ticks] === '`') ticks++;
      const fence = '`'.repeat(ticks);
      const end = segment.indexOf(fence, i + ticks);
      if (end >= 0) {
        out += segment.slice(i, end + ticks);
        i = end + ticks;
        continue;
      }
      out += segment.slice(i);
      break;
    }
    if (ch === '$') {
      const isDouble = segment[i + 1] === '$';
      const delim = isDouble ? '$$' : '$';
      const end = segment.indexOf(delim, i + delim.length);
      if (end >= 0) {
        out += segment.slice(i, end + delim.length);
        i = end + delim.length;
        continue;
      }
    }
    if (ch === '[' && segment[i + 1] === '[') {
      MENTION_RE.lastIndex = i;
      const m = MENTION_RE.exec(segment);
      if (m && m.index === i) {
        const safeTitle = m[2].replace(/([[\]])/g, '\\$1');
        out += `[${safeTitle}](#page:${m[1]})`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

// Turn workspace mentions into regular links with a custom scheme while leaving fenced code, inline code, and math untouched.
function preprocess(text: string): string {
  if (!text.includes('[[')) return text;
  const lines = text.split('\n');
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let inDisplayMath = false;
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!inDisplayMath) {
        const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
          const marker = fence[1];
          const rest = fence[2];
          if (fenceChar === null) {
            if (marker[0] === '~' || !rest.includes('`')) {
              fenceChar = marker[0];
              fenceLen = marker.length;
            }
          } else if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
            fenceChar = null;
            fenceLen = 0;
          }
          return line;
        }
      }
      if (fenceChar !== null) return line;
      if (trimmed === '$$') {
        inDisplayMath = !inDisplayMath;
        return line;
      }
      if (inDisplayMath || !line.includes('[[')) return line;
      return replaceMentionsOutsideInlineCodeAndMath(line);
    })
    .join('\n');
}

function urlTransform(url: string): string {
  return url.startsWith('#page:') ? url : sanitizeHref(url) || '';
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  return Promise.resolve(false);
}

const CALLOUT_STYLES: Record<
  CalloutKind,
  { bg: string; border: string; iconColor: string; titleColor: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  note: {
    bg: 'bg-[#F3F6FA] dark:bg-[#1E2733]',
    border: 'border-[#2383E2]/18 dark:border-[#529CCA]/24',
    iconColor: 'text-[#2383E2] dark:text-[#63A9E8]',
    titleColor: 'text-[#1D5A96] dark:text-[#89C0F2]',
    Icon: Info,
  },
  tip: {
    bg: 'bg-[#F1F7F3] dark:bg-[#1C2A22]',
    border: 'border-[#2E7D52]/18 dark:border-[#4BA373]/24',
    iconColor: 'text-[#2E7D52] dark:text-[#66C28F]',
    titleColor: 'text-[#215C3C] dark:text-[#8CD6AC]',
    Icon: Lightbulb,
  },
  important: {
    bg: 'bg-[#F6F2FA] dark:bg-[#272030]',
    border: 'border-[#9065B0]/20 dark:border-[#B48BD6]/25',
    iconColor: 'text-[#9065B0] dark:text-[#C29CE2]',
    titleColor: 'text-[#6A4785] dark:text-[#D3B6ED]',
    Icon: Sparkles,
  },
  warning: {
    bg: 'bg-[#FBF6EA] dark:bg-[#2D2518]',
    border: 'border-[#CB912F]/24 dark:border-[#E0A948]/26',
    iconColor: 'text-[#C4841D] dark:text-[#EBB95E]',
    titleColor: 'text-[#8C5B0E] dark:text-[#F3CB82]',
    Icon: AlertTriangle,
  },
  caution: {
    bg: 'bg-[#FDF2F2] dark:bg-[#2E1E1F]',
    border: 'border-[#EB5757]/22 dark:border-[#F07171]/26',
    iconColor: 'text-[#D44C47] dark:text-[#F2827E]',
    titleColor: 'text-[#9E2F2B] dark:text-[#F7A3A0]',
    Icon: Flame,
  },
};

/** Strips the entire first header line (including any inline bold/code/links) through the first newline or <br>. */
function stripFirstLine(node: React.ReactNode): { result: React.ReactNode; foundBreak: boolean } {
  if (typeof node === 'string') {
    const nl = node.indexOf('\n');
    if (nl >= 0) return { result: node.slice(nl + 1), foundBreak: true };
    return { result: '', foundBreak: false };
  }
  if (Array.isArray(node)) {
    let found = false;
    const out: React.ReactNode[] = [];
    for (let i = 0; i < node.length; i++) {
      if (found) {
        out.push(node[i]);
        continue;
      }
      const child = node[i];
      if (React.isValidElement(child) && child.type === 'br') {
        found = true;
        continue;
      }
      const step = stripFirstLine(child);
      if (step.foundBreak) {
        found = true;
        if (step.result !== '' && step.result !== null && step.result !== undefined) {
          out.push(<React.Fragment key={i}>{step.result}</React.Fragment>);
        }
      }
    }
    return { result: out, foundBreak: found };
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    if (node.type === 'br') return { result: null, foundBreak: true };
    const step = stripFirstLine(node.props.children);
    if (!step.foundBreak) return { result: null, foundBreak: false };
    return { result: React.cloneElement(node, undefined, step.result), foundBreak: true };
  }
  return { result: null, foundBreak: false };
}

const MarkdownCodeBlock: React.FC<{
  children: React.ReactNode;
  onInsert?: (markdown: string) => void;
  disableCollapse?: boolean;
  defaultExpanded?: boolean;
}> = memo(function MarkdownCodeBlock({ children, onInsert, disableCollapse = false, defaultExpanded = false }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);

  const codeEl = React.Children.toArray(children).find((child) =>
    React.isValidElement(child)
  ) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;

  const className = codeEl?.props?.className || '';
  const langMatch = /language-([^\s]+)/i.exec(className);
  const rawLang = langMatch ? langMatch[1] : '';
  const displayLang = formatCodeLanguage(rawLang);
  const rawCode = useMemo(() => extractNodeText(codeEl?.props?.children ?? children).replace(/\n$/, ''), [codeEl, children]);
  const lineCount = useMemo(() => (rawCode ? rawCode.split('\n').length : 0), [rawCode]);
  const isCollapsible = !disableCollapse && lineCount > COLLAPSE_LINE_THRESHOLD;

  const handleCopy = useCallback(() => {
    void copyText(rawCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  }, [rawCode]);

  const handleInsert = useCallback(() => {
    if (!onInsert) return;
    const fenceLang = rawLang || '';
    onInsert(`\`\`\`${fenceLang}\n${rawCode}\n\`\`\``);
  }, [onInsert, rawLang, rawCode]);

  if (rawLang === 'mynotion-ui') return <Suspense fallback={<div className="notion-ui-placeholder" aria-label="正在载入交互内容" />}><GeneratedUi raw={rawCode} /></Suspense>;

  return (
    <div className="notion-code-card group/code my-3 rounded-[11px] border border-black/[0.075] dark:border-white/[0.085] bg-[#F7F6F3] dark:bg-[#222220] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-black/[0.055] dark:border-white/[0.065] bg-black/[0.02] dark:bg-white/[0.025]">
        <div className="flex items-center gap-2 min-w-0 text-[12px] text-[#787774] dark:text-[#9B9A97] select-none">
          <span className="font-medium text-[#5A5956] dark:text-[#C7C6C2] truncate">{displayLang}</span>
          {lineCount > 10 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums shrink-0">{lineCount} 行</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            data-glass-press="subtle"
            onClick={() => setWrapped((v) => !v)}
            aria-label={wrapped ? '取消自动换行' : '自动换行'}
            title={wrapped ? '取消自动换行' : '自动换行'}
            className={`h-7 px-1.5 rounded-md inline-flex items-center justify-center transition-colors ${
              wrapped
                ? 'bg-black/[0.08] dark:bg-white/[0.12] text-[#191919] dark:text-[#EBEBEB]'
                : 'text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
            }`}
          >
            <WrapText className="w-3.5 h-3.5" />
          </button>

          {onInsert && (
            <button
              type="button"
              data-glass-press="subtle"
              onClick={handleInsert}
              aria-label="插入代码块到页面"
              title="插入到页面"
              className="h-7 px-2 rounded-md inline-flex items-center gap-1 text-[12px] text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
            >
              <FileInput className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">插入</span>
            </button>
          )}

          <button
            type="button"
            data-glass-press="subtle"
            onClick={handleCopy}
            aria-label="复制代码"
            className={`h-7 px-2 rounded-md inline-flex items-center gap-1 text-[12px] transition-colors ${
              copied
                ? 'text-[#2E7D52] dark:text-[#66C28F]'
                : 'text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
            }`}
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      <div className="relative">
        <pre
          className={`notion-code-pre !m-0 !rounded-none !bg-transparent px-3.5 py-3 text-[13.5px] leading-[1.6] ${
            wrapped ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto'
          } ${isCollapsible && !expanded ? 'max-h-[340px] overflow-hidden' : ''}`}
        >
          {children}
        </pre>

        {isCollapsible && !expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[#F7F6F3] via-[#F7F6F3]/85 to-transparent dark:from-[#222220] dark:via-[#222220]/85" />
        )}
      </div>

      {isCollapsible && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full py-1.5 border-t border-black/[0.055] dark:border-white/[0.065] flex items-center justify-center gap-1 text-[12px] font-medium text-[#787774] dark:text-[#ABA9A4] hover:text-[#191919] dark:hover:text-[#EBEBEB] hover:bg-black/[0.03] dark:hover:bg-white/[0.04] transition-colors"
        >
          {expanded ? (
            <>
              <ChevronUp className="w-3.5 h-3.5" />
              <span>收起代码</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" />
              <span>展开全部 {lineCount} 行</span>
            </>
          )}
        </button>
      )}
    </div>
  );
});

const MarkdownBlockquote: React.FC<{ children: React.ReactNode }> = memo(function MarkdownBlockquote({ children }) {
  const childArray = React.Children.toArray(children).filter(
    (c) => !(typeof c === 'string' && c.trim() === '')
  );
  const firstChild = childArray[0];
  const firstText = extractNodeText(firstChild);
  const callout = parseCalloutHeader(firstText);

  if (callout) {
    const style = CALLOUT_STYLES[callout.kind];
    const Icon = style.Icon;
    const stripped = stripFirstLine(firstChild);
    const cleanedFirst = stripped.foundBreak ? stripped.result : null;
    const hasFirstBody = Boolean(cleanedFirst) && extractNodeText(cleanedFirst).trim().length > 0;

    return (
      <div
        role="note"
        className={`notion-md-callout my-3 px-3.5 py-3 rounded-[11px] border ${style.bg} ${style.border} flex items-start gap-2.5`}
      >
        <Icon className={`w-[18px] h-[18px] shrink-0 mt-[2px] ${style.iconColor}`} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className={`text-[13.5px] font-semibold leading-[1.35] ${style.titleColor}`}>{callout.title}</div>
          <div className="notion-md-callout-body text-[14.5px] leading-[1.6] text-[#262624] dark:text-[#E3E3E0]">
            {hasFirstBody && cleanedFirst}
            {childArray.slice(1)}
          </div>
        </div>
      </div>
    );
  }

  return (
    <blockquote className="notion-md-quote my-3 px-3.5 py-2.5 rounded-[10px] bg-black/[0.025] dark:bg-white/[0.038] border border-black/[0.06] dark:border-white/[0.075] text-[#4A4945] dark:text-[#CFCFC9]">
      {children}
    </blockquote>
  );
});

const MarkdownImage: React.FC<{ src?: string; alt?: string }> = memo(function MarkdownImage({ src, alt }) {
  const [failed, setFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  // Only the app's own images load by themselves; an image on another host is a request that can carry private
  // text in its URL (see shellImagePolicy), so it shows as a labelled link instead.
  const source = useMemo(() => classifyImageSource(src, typeof window === 'undefined' ? undefined : window.location.origin), [src]);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  useEffect(() => {
    if (!zoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomed(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomed]);

  if (source.kind === 'external') {
    return (
      <a
        href={source.href}
        target="_blank"
        rel="noreferrer noopener"
        data-external-image=""
        aria-label={`外部图片，来自 ${source.host}，点按在浏览器中打开`}
        className="my-2 inline-flex max-w-full items-center gap-2 px-3 py-2 rounded-[10px] border border-black/[0.08] dark:border-white/[0.09] bg-[#F7F6F3] dark:bg-white/[0.04] text-[13px] text-[#787774] dark:text-[#9B9A97] no-underline"
      >
        <ExternalLink className="w-3.5 h-3.5 shrink-0" />
        <span className="min-w-0 truncate">外部图片 · {source.host}</span>
      </a>
    );
  }

  if (source.kind === 'blocked' || failed) {
    return (
      <span className="my-2 inline-flex items-center gap-2 px-3 py-2 rounded-[10px] border border-black/[0.08] dark:border-white/[0.09] bg-[#F7F6F3] dark:bg-white/[0.04] text-[13px] text-[#787774] dark:text-[#9B9A97]">
        <span>图片暂不可用{alt ? `：${alt}` : ''}</span>
      </span>
    );
  }

  const imageSrc = source.src;
  const portalTarget = typeof document !== 'undefined' ? document.getElementById('root') || document.body : null;

  return (
    <>
      <button
        type="button"
        onClick={() => setZoomed(true)}
        aria-label={alt ? `放大查看图片：${alt}` : '放大查看图片'}
        className="block my-2.5 rounded-[10px] overflow-hidden border border-black/[0.07] dark:border-white/[0.08] cursor-zoom-in focus-visible:outline-2 focus-visible:outline-[#2383E2]"
      >
        <img
          src={imageSrc}
          alt={alt || '文档插图'}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="max-w-full max-h-[380px] object-contain block"
        />
      </button>

      {zoomed &&
        portalTarget &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={alt || '图片预览'}
            onClick={() => setZoomed(false)}
            data-layout-fixed="full-screen image preview"
            className="fixed inset-0 z-[260] bg-black/80 flex items-center justify-center p-4 animate-[notion-fade-in_160ms_ease-out]"
          >
            <button
              type="button"
              onClick={() => setZoomed(false)}
              aria-label="关闭图片预览"
              className="absolute top-[calc(var(--safe-top)+12px)] right-4 w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center"
            >
              <X className="w-5 h-5" />
            </button>
            <img
              src={imageSrc}
              alt={alt || '文档插图'}
              referrerPolicy="no-referrer"
              onClick={(e) => e.stopPropagation()}
              className="max-w-full max-h-[calc(var(--viewport-height)*0.86)] rounded-xl object-contain shadow-2xl"
            />
          </div>,
          portalTarget
        )}
    </>
  );
});

function useMarkdownComponents(
  onOpenPage?: (pageId: string) => void,
  onInsert?: (markdown: string) => void,
  defaultCodeExpanded = false
): Components {
  return useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        if (!href) {
          return <span className="text-[#787774] dark:text-[#9B9A97]">{children}</span>;
        }
        if (href.startsWith('#page:')) {
          const id = href.slice(6);
          return (
            <a
              href={`/page/${encodeURIComponent(id)}`}
              data-glass-press="subtle"
              className="notion-md-mention inline-flex items-center gap-1 px-1.5 py-0.5 -my-0.5 rounded-[6px] bg-black/[0.045] dark:bg-white/[0.075] hover:bg-black/[0.08] dark:hover:bg-white/[0.12] no-underline text-[#191919] dark:text-[#EBEBEB] font-medium transition-colors"
              onClick={(e) => {
                e.preventDefault();
                onOpenPage?.(id);
              }}
            >
              <NotionPageIcon className="w-3.5 h-3.5 shrink-0 text-[#787774] dark:text-[#9B9A97]" />
              <span className="underline decoration-black/25 dark:decoration-white/25 underline-offset-[3px]">{children}</span>
            </a>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        );
      },
      pre: ({ children }) => (
        <MarkdownCodeBlock onInsert={onInsert} defaultExpanded={defaultCodeExpanded}>
          {children}
        </MarkdownCodeBlock>
      ),
      table: ({ children }) => <ResponsiveTable>{children}</ResponsiveTable>,
      blockquote: ({ children }) => <MarkdownBlockquote>{children}</MarkdownBlockquote>,
      img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
      input: ({ checked, type }) => {
        if (type === 'checkbox') {
          const isChecked = Boolean(checked);
          return (
            <span
              role="checkbox"
              aria-checked={isChecked}
              className={`notion-md-checkbox inline-flex items-center justify-center w-[15px] h-[15px] rounded-[4px] mr-2 align-[-2px] transition-colors ${
                isChecked
                  ? 'bg-[#2383E2] text-white border border-[#2383E2]'
                  : 'border-[1.5px] border-black/28 dark:border-white/30 bg-transparent'
              }`}
            >
              {isChecked && <Check className="w-3 h-3" strokeWidth={3} />}
            </span>
          );
        }
        return <input type={type} checked={Boolean(checked)} readOnly />;
      },
    }),
    [onOpenPage, onInsert, defaultCodeExpanded]
  );
}

/** Renders markdown nodes without a wrapper so chunks can share one `.notion-md` container. */
const MarkdownFragment = memo(function MarkdownFragment({
  text,
  onOpenPage,
  onInsert,
  wrapped = false,
  animateEnter = false,
  defaultCodeExpanded = false,
  deferHighlight = false,
}: {
  text: string;
  onOpenPage?: (pageId: string) => void;
  onInsert?: (markdown: string) => void;
  wrapped?: boolean;
  animateEnter?: boolean;
  defaultCodeExpanded?: boolean;
  deferHighlight?: boolean;
}) {
  const components = useMarkdownComponents(onOpenPage, onInsert, defaultCodeExpanded);
  const processed = useMemo(() => preprocess(text), [text]);
  const tier = selectMarkdownPluginTier(processed);
  const wantsMath = tier === 'math' || tier === 'full';
  // The streaming tail defers highlighting (it would re-run every frame), math stays live.
  const wantsCode = (tier === 'code' || tier === 'full') && !deferHighlight;
  const math = useLazyPlugins(mathPlugins, wantsMath);
  const code = useLazyPlugins(codePlugins, wantsCode);
  const rehypePlugins = useMemo<PluginList>(
    () => (code && math ? [...(code.rehype as unknown[]), ...(math.rehype as unknown[])] : code ? code.rehype : math ? math.rehype : NO_REHYPE) as PluginList,
    [code, math],
  );
  const content = (
    <UiStreamingContext.Provider value={deferHighlight}>
    <ReactMarkdown
      remarkPlugins={math ? math.remark : REMARK_PLAIN}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {processed}
    </ReactMarkdown>
    </UiStreamingContext.Provider>
  );
  if (wrapped) {
    return (
      <div className={animateEnter ? 'notion-md-stream-chunk notion-md-stream-chunk-enter' : 'notion-md-stream-chunk'}>
        {content}
      </div>
    );
  }
  return content;
});

export const Markdown: React.FC<MarkdownProps> = memo(({ text, className, onOpenPage, onInsert }) => (
  <div className={`notion-md ${className || ''}`}>
    <MarkdownFragment text={text} onOpenPage={onOpenPage} onInsert={onInsert} />
  </div>
));
Markdown.displayName = 'Markdown';

/**
 * Block-memoized Markdown renderer used across the entire streaming -> complete lifecycle:
 * - Splits into top-level blocks so finished paragraphs are memoized (O(1) per token).
 * - Stabilizes unclosed syntax (**, ~~, `, ```, $$) on the active tail chunk while streaming.
 * - Keeps the exact same wrapper structure upon completion so zero DOM nodes remount and scroll/code state never jumps.
 */
export const StreamingMarkdown: React.FC<StreamingMarkdownProps> = memo(
  ({ text, className, onOpenPage, onInsert, streaming = true }) => {
    const reveal = useSmoothStreamingText(text, streaming);
    const presenting = streaming || reveal.pending;
    const accumulator = useRef<StreamingMarkdownBlocks | null>(null);
    if (!accumulator.current) accumulator.current = new StreamingMarkdownBlocks();
    const blocks = useMemo(() => {
      const raw = accumulator.current!.update(reveal.text);
      if (!presenting || raw.length === 0) return raw;
      const lastIdx = raw.length - 1;
      raw[lastIdx] = stabilizeStreamingMarkdown(raw[lastIdx]);
      return raw;
    }, [reveal.text, presenting]);

    return (
      <div className={`notion-md ${presenting ? 'notion-md-streaming' : ''} ${className || ''}`} data-stream-pending={reveal.pending ? '' : undefined}>
        {blocks.map((block, i) => (
          <MarkdownFragment
            key={i}
            text={block}
            onOpenPage={onOpenPage}
            onInsert={onInsert}
            wrapped
            animateEnter={presenting && i === blocks.length - 1}
            defaultCodeExpanded
            deferHighlight={presenting && i === blocks.length - 1}
          />
        ))}
      </div>
    );
  }
);
StreamingMarkdown.displayName = 'StreamingMarkdown';
