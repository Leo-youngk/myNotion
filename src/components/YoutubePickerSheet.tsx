import React, { useEffect, useRef, useState } from 'react';
import { Check, Link2, Loader2, Play, Search, X } from 'lucide-react';
import type { YoutubeTranscriptImportResult, YoutubeVideoSummary } from '../types/workspace';
import { api } from '../lib/api';
import { extractYoutubeVideoId, isYoutubeUrl } from '../lib/youtube';
import { ActionSheet } from './ActionSheet';

interface YoutubePickerSheetProps {
  open: boolean;
  onClose: () => void;
  /** Video IDs already attached in the current composer draft. */
  attachedVideoIds: ReadonlySet<string>;
  /** Initial search query or pasted YouTube URL when opened from the composer. */
  initialQuery?: string;
  onImported: (result: YoutubeTranscriptImportResult) => void;
}

export const YoutubePickerSheet: React.FC<YoutubePickerSheetProps> = ({
  open,
  onClose,
  attachedVideoIds,
  initialQuery = '',
  onImported,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const [videos, setVideos] = useState<YoutubeVideoSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [extractingId, setExtractingId] = useState<string | null>(null);
  const [extractSeconds, setExtractSeconds] = useState(0);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [searchedQuery, setSearchedQuery] = useState('');
  const searchAbortRef = useRef<AbortController | null>(null);
  const extractAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    setExtractSeconds(0);
    if (!extractingId) return;
    const started = Date.now();
    const timer = window.setInterval(() => setExtractSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [extractingId]);
  const extractLabel = `正在读取视频 · ${extractSeconds} 秒`;

  const trimmed = query.trim();
  const directVideoId = extractYoutubeVideoId(trimmed);
  const isDirectLink = Boolean(directVideoId && (isYoutubeUrl(trimmed) || /^[A-Za-z0-9_-]{11}$/.test(trimmed)));

  useEffect(() => {
    if (!open) {
      searchAbortRef.current?.abort();
      extractAbortRef.current?.abort();
      setExtractingId(null);
      setExtractError(null);
      return;
    }
    if (initialQuery) setQuery(initialQuery);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, [open, initialQuery]);

  const runSearch = async (raw: string) => {
    const q = raw.trim();
    if (!q || extractYoutubeVideoId(q)) {
      setVideos([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await api.searchYoutube(q, 8, controller.signal);
      if (controller.signal.aborted) return;
      setVideos(res.videos);
      setSearchedQuery(q);
    } catch (err) {
      if (controller.signal.aborted) return;
      setSearchError(err instanceof Error ? err.message : 'YouTube 搜索失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    if (!trimmed || isDirectLink) {
      searchAbortRef.current?.abort();
      setSearching(false);
      setSearchError(null);
      if (!trimmed) {
        setVideos([]);
        setSearchedQuery('');
      }
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(trimmed);
    }, 360);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, trimmed, isDirectLink]);

  const handleExtract = async (videoIdOrUrl: string, keyId: string) => {
    if (extractingId) return;
    extractAbortRef.current?.abort();
    const controller = new AbortController();
    extractAbortRef.current = controller;
    setExtractingId(keyId);
    setExtractError(null);
    try {
      const result = await api.importYoutubeTranscript({ videoIdOrUrl }, controller.signal);
      if (controller.signal.aborted) return;
      onImported(result);
      setQuery('');
      setVideos([]);
      setSearchedQuery('');
      onClose();
    } catch (err) {
      if (controller.signal.aborted) return;
      setExtractError(err instanceof Error ? err.message : '提取视频原文失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted) setExtractingId(null);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed) return;
    if (isDirectLink && directVideoId) {
      void handleExtract(trimmed, directVideoId);
      return;
    }
    void runSearch(trimmed);
  };

  return (
    <ActionSheet
      open={open}
      title="YouTube 视频原文"
      subtitle="搜索视频或粘贴链接，读取视频的公开字幕"
      autoFocusInput
      onClose={onClose}
    >
      <div className="px-1.5 pb-2 space-y-3">
        <form onSubmit={handleSubmit} className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3.5 w-4 h-4 text-[#8F8E8A]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setExtractError(null);
            }}
            placeholder="搜索视频（如 jay shetty podcast）或粘贴链接"
            aria-label="搜索 YouTube 视频或输入链接"
            className="w-full h-11 pl-10 pr-9 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] text-[15px] text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#9B9A97] dark:placeholder:text-[#7F7D78] border border-black/[0.08] dark:border-white/[0.10] focus:outline-none focus:border-[#2383E2]"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setVideos([]);
                setSearchError(null);
                setExtractError(null);
                setSearchedQuery('');
                inputRef.current?.focus();
              }}
              aria-label="清空搜索词"
              className="absolute right-2.5 w-6 h-6 rounded-full flex items-center justify-center text-[#8F8E8A] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </form>

        {extractError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/20 text-[13px] text-red-600 dark:text-red-400"
          >
            {extractError}
          </div>
        )}

        {isDirectLink && directVideoId && (
          <button
            type="button"
            disabled={Boolean(extractingId)}
            onClick={() => void handleExtract(trimmed, directVideoId)}
            className="w-full p-3 rounded-xl flex items-center gap-3 text-left bg-[#2383E2]/10 hover:bg-[#2383E2]/15 border border-[#2383E2]/25 transition-colors disabled:opacity-60"
          >
            <span className="shrink-0 w-10 h-10 rounded-xl bg-[#FF0033]/12 text-[#E62117] dark:text-[#FF4E45] flex items-center justify-center">
              {extractingId === directVideoId ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <Link2 className="w-5 h-5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[14.5px] font-medium text-[#191919] dark:text-[#EBEBEB]">
                {extractingId === directVideoId ? extractLabel : '读取该 YouTube 视频'}
              </div>
              <div className="text-[12.5px] text-[#787774] dark:text-[#ABA9A4] truncate">
                视频 ID：{directVideoId}
                {attachedVideoIds.has(directVideoId) ? ' · 已附加到当前对话' : ''}
              </div>
            </div>
          </button>
        )}

        {!isDirectLink && searching && (
          <div className="py-6 flex items-center justify-center gap-2 text-[13.5px] text-[#8A8985]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>正在搜索 YouTube 视频…</span>
          </div>
        )}

        {!isDirectLink && !searching && searchError && (
          <div className="py-5 px-3 text-center space-y-2">
            <p className="text-[13.5px] text-red-500">{searchError}</p>
            <button
              type="button"
              onClick={() => void runSearch(trimmed)}
              className="h-8 px-3.5 rounded-lg bg-black/[0.05] dark:bg-white/[0.08] text-[13px] font-medium"
            >
              重试搜索
            </button>
          </div>
        )}

        {!isDirectLink && !searching && !searchError && videos.length > 0 && (
          <div className="space-y-1.5 max-h-[calc(var(--viewport-height)*0.52)] overflow-y-auto pr-0.5">
            {videos.map((video) => {
              const isBusy = extractingId === video.videoId;
              const alreadyAttached = attachedVideoIds.has(video.videoId);
              const metaParts = [video.channel, video.viewCountText, video.publishedText].filter(Boolean);
              return (
                <button
                  key={video.videoId}
                  type="button"
                  disabled={Boolean(extractingId)}
                  onClick={() => void handleExtract(video.url, video.videoId)}
                  className="w-full p-2 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.045] dark:hover:bg-white/[0.06] active:scale-[0.99] transition-all disabled:opacity-60"
                >
                  <div className="relative shrink-0 w-[108px] aspect-video rounded-lg overflow-hidden bg-black/10 dark:bg-white/10">
                    <img
                      src={video.thumbnailUrl}
                      alt=""
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                    {video.duration && (
                      <span className="absolute right-1 bottom-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[10.5px] font-medium leading-none tabular-nums">
                        {video.duration}
                      </span>
                    )}
                    {isBusy && (
                      <span className="absolute inset-0 bg-black/45 flex items-center justify-center text-white">
                        <Loader2 className="w-5 h-5 animate-spin" />
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-[14px] font-medium leading-[1.35] text-[#191919] dark:text-[#EBEBEB] line-clamp-2">
                      {video.title}
                    </div>
                    {metaParts.length > 0 && (
                      <div className="text-[12px] text-[#787774] dark:text-[#ABA9A4] truncate">
                        {metaParts.join(' · ')}
                      </div>
                    )}
                    {isBusy && (
                      <div className="text-[11.5px] text-[#2383E2]">{extractLabel}</div>
                    )}
                  </div>
                  {alreadyAttached && !isBusy && (
                    <span
                      title="已添加到当前提问"
                      className="shrink-0 w-6 h-6 rounded-full bg-[#2383E2]/12 text-[#2383E2] flex items-center justify-center"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {!isDirectLink && !searching && !searchError && videos.length === 0 && (
          <div className="py-5 px-2 text-center space-y-1.5">
            {searchedQuery ? (
              <p className="text-[13.5px] text-[#8A8985]">没有找到与「{searchedQuery}」相关的视频，换个关键词或直接粘贴链接试试。</p>
            ) : (
              <>
                <div className="mx-auto w-9 h-9 rounded-full bg-[#FF0033]/10 text-[#E62117] dark:text-[#FF4E45] flex items-center justify-center">
                  <Play className="w-4 h-4 fill-current translate-x-[0.5px]" />
                </div>
                <p className="text-[13.5px] text-[#787774] dark:text-[#ABA9A4]">
                  输入播客或视频名称即可直接挑选，或直接粘贴 YouTube 链接一键提取原文
                </p>
              </>
            )}
          </div>
        )}
      </div>
    </ActionSheet>
  );
};
