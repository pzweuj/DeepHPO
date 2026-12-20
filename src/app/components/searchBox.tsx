'use client';

import React, { useMemo } from 'react';
import { createPortal } from 'react-dom';

interface SearchBoxProps {
  initialQuery: string;
  onSearch: (query: string) => void;
  isLoading?: boolean;
  searchType: string;
  onTypeChange: (type: string) => void;
  elapsedTime?: number;
  wordMap?: Map<string, { hpoIds: string[]; type: 'exact' | 'substring' }>;
}

const MAX_INPUT_LENGTH = 2000;

export default function SearchBox({
  initialQuery,
  onSearch,
  isLoading,
  searchType,
  onTypeChange,
  elapsedTime = 0,
  wordMap,
}: SearchBoxProps) {
  const [localQuery, setLocalQuery] = React.useState(initialQuery);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const highlightRef = React.useRef<HTMLDivElement>(null);
  const hideTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoverTooltip, setHoverTooltip] = React.useState<{
    hpoIds: string[];
    position: { top: number; left: number };
    placement: 'top' | 'bottom';
  } | null>(null);

  React.useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  const cancelTooltipHide = React.useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleTooltipHide = React.useCallback(() => {
    cancelTooltipHide();
    hideTimerRef.current = setTimeout(() => {
      setHoverTooltip(null);
    }, 150);
  }, [cancelTooltipHide]);

  const handleScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    if (highlightRef.current) {
      highlightRef.current.scrollTop = e.currentTarget.scrollTop;
      highlightRef.current.scrollLeft = e.currentTarget.scrollLeft;
    }
    setHoverTooltip(null);
  };

  const handleWordMouseEnter = React.useCallback(
    (e: React.MouseEvent<HTMLSpanElement>, hpoIds: string[]) => {
      cancelTooltipHide();
      const rect = e.currentTarget.getBoundingClientRect();
      const viewportMidY = window.innerHeight / 2;
      const tooltipHalfWidth = 140; // max-w-[280px] / 2
      const centerX = rect.left + rect.width / 2;
      const clampedLeft = Math.max(tooltipHalfWidth, Math.min(centerX, window.innerWidth - tooltipHalfWidth));

      setHoverTooltip({
        hpoIds,
        position: {
          top: rect.top > viewportMidY ? rect.top - 6 : rect.bottom + 4,
          left: clampedLeft,
        },
        placement: rect.top > viewportMidY ? 'top' : 'bottom',
      });
    },
    [cancelTooltipHide],
  );

  const handleWordClick = React.useCallback(() => {
    textareaRef.current?.focus();
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isLoading && localQuery.trim() && localQuery.length <= MAX_INPUT_LENGTH) {
      onSearch(localQuery.trim());
    }
  };

  // 高亮匹配词：单次正则扫描（长词优先），避免 O(词数 × 文本长度)
  const highlightedContent = useMemo(() => {
    if (!wordMap || wordMap.size === 0 || !localQuery) return null;

    const lowerMap = new Map<string, { hpoIds: string[]; type: 'exact' | 'substring' }>();
    wordMap.forEach((entry, word) => {
      const key = word.toLowerCase();
      if (key.length >= 2) lowerMap.set(key, entry);
    });
    if (lowerMap.size === 0) return null;

    const words = Array.from(lowerMap.keys()).sort((a, b) => b.length - a.length);
    const escaped = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    let regex: RegExp;
    try {
      regex = new RegExp(escaped.join('|'), 'gi');
    } catch {
      return null;
    }

    const result: React.ReactNode[] = [];
    let cursor = 0;
    let index = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(localQuery)) !== null) {
      const matchedText = match[0];
      if (!matchedText) break;
      const entry = lowerMap.get(matchedText.toLowerCase());
      if (!entry) continue;

      const start = match.index;
      if (start > cursor) {
        result.push(
          <span key={`t-${index}`} className="text-gray-900 dark:text-gray-100">
            {localQuery.slice(cursor, start)}
          </span>
        );
      }

      result.push(
        <span
          key={`h-${index}`}
          className="relative inline pointer-events-auto cursor-help"
          onMouseEnter={(e) => handleWordMouseEnter(e, entry.hpoIds)}
          onMouseLeave={scheduleTooltipHide}
          onClick={handleWordClick}
        >
          <span
            className={
              entry.type === 'exact'
                ? 'text-blue-600 dark:text-blue-400 border-b border-dashed border-blue-400 dark:border-blue-500'
                : 'text-purple-600 dark:text-purple-400 border-b border-dashed border-purple-400 dark:border-purple-500'
            }
          >
            {matchedText}
          </span>
        </span>
      );

      cursor = start + matchedText.length;
      index += 1;
    }

    if (index === 0) return null;

    if (cursor < localQuery.length) {
      result.push(
        <span key="t-end" className="text-gray-900 dark:text-gray-100">
          {localQuery.slice(cursor)}
        </span>
      );
    }

    return result;
  }, [localQuery, wordMap, handleWordMouseEnter, scheduleTooltipHide, handleWordClick]);

  const hasHighlight = Boolean(highlightedContent);

  return (
    <form onSubmit={handleSubmit} className="relative w-full h-full">
      {/* 底层 textarea：保留背景与原生输入/选择/滚动；高亮态时隐藏文字并显式保持可见光标 */}
      <textarea
        ref={textareaRef}
        id="phenotypeSearchInput"
        name="q"
        value={localQuery}
        onChange={(e) => setLocalQuery(e.target.value)}
        onScroll={handleScroll}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (!isLoading && localQuery.trim() && localQuery.length <= MAX_INPUT_LENGTH) {
              onSearch(localQuery.trim());
            }
          }
        }}
        placeholder="输入临床信息，提取HPO表型术语"
        className={`relative z-0 w-full h-full pl-6 pr-6 pt-4 pb-14 rounded-2xl border border-gray-200 dark:border-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:focus:ring-blue-600 bg-white dark:bg-gray-800 shadow-sm transition-colors text-base resize-none scrollbar-hide leading-[1.35] ${
          hasHighlight
            ? 'text-transparent caret-gray-900 dark:caret-gray-100'
            : 'text-gray-900 dark:text-gray-100'
        }`}
      />

      {/* 高亮覆盖层（位于 textarea 之上、pointer-events-none，仅高亮词允许 hover 触发提示） */}
      {hasHighlight && (
        <div
          ref={highlightRef}
          aria-hidden="true"
          className="absolute inset-0 z-10 pl-6 pr-6 pt-4 pb-14 rounded-2xl border border-transparent text-base leading-[1.35] whitespace-pre-wrap break-words overflow-hidden pointer-events-none"
        >
          {highlightedContent}
        </div>
      )}

      {/* 模式切换 */}
      <button
        type="button"
        onClick={() => onTypeChange(searchType === 'matcher' ? 'searcher' : 'matcher')}
        className="absolute left-3 bottom-3 z-20 px-4 py-2 rounded-xl transition-colors text-white text-sm font-medium bg-blue-500 shadow-sm hover:bg-blue-600"
      >
        {searchType === 'matcher' ? 'LLM' : '表型'}
      </button>

      {/* 搜索按钮 */}
      <button
        type="submit"
        disabled={isLoading || !localQuery.trim() || localQuery.length > MAX_INPUT_LENGTH}
        className={`absolute right-3 bottom-3 z-20 px-4 py-2 rounded-xl transition-colors text-white text-sm font-medium ${
          isLoading || !localQuery.trim() || localQuery.length > MAX_INPUT_LENGTH
            ? 'bg-gray-400 cursor-not-allowed'
            : 'bg-blue-500 hover:bg-blue-600'
        }`}
      >
        {isLoading ? (
          <span>{elapsedTime}s</span>
        ) : (
          <span>搜索</span>
        )}
      </button>

      {/* Tooltip via portal to escape overflow-hidden */}
      {!isLoading && hoverTooltip && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed z-50 pointer-events-auto"
          style={{
            top: hoverTooltip.position.top,
            left: hoverTooltip.position.left,
            transform: hoverTooltip.placement === 'top' ? 'translate(-50%, -100%)' : 'translateX(-50%)',
          }}
          onMouseEnter={cancelTooltipHide}
          onMouseLeave={scheduleTooltipHide}
        >
          <span className="block bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-lg shadow-lg px-2 py-1.5 text-xs whitespace-normal max-w-[280px]">
            {hoverTooltip.hpoIds.map((id, j) => (
              <span key={id}>
                {j > 0 && ', '}
                <a
                  href={`https://hpo.jax.org/browse/term/${id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-gray-700 dark:text-gray-300 hover:text-blue-500 underline-offset-2 hover:underline"
                  onClick={(e) => e.stopPropagation()}
                >{id}</a>
              </span>
            ))}
          </span>
        </div>,
        document.body,
      )}
    </form>
  );
}
