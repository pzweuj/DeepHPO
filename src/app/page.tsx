'use client';
import { Suspense, useEffect, useState, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';

import Table from './components/table';
import SearchBox from './components/searchBox';
import type { TableData } from '@/types/hpo';

export default function Home() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-gradient-to-b from-gray-100 to-gray-200 dark:from-gray-950 dark:to-gray-900 p-8 flex items-center justify-center">
        <div className="text-gray-500 dark:text-gray-400">加载中...</div>
      </div>
    }>
      <HomeContent />
    </Suspense>
  );
}

type HighlightEntry = { hpoIds: string[]; type: 'exact' | 'substring' };

const INITIAL_TABLE_DATA: TableData[] = [{
  hpo: 'HP:0000001',
  name: 'All',
  chineseName: '所有表型',
  definition: 'Ready',
  definitionCn: '等待查询',
  confidence: '-',
  remark: '等待查询'
}];

const SETTINGS_EVENT = 'deephpo-settings-change';

function subscribeSettings(onStoreChange: () => void): () => void {
  const handler = () => onStoreChange();
  window.addEventListener('storage', handler);
  window.addEventListener(SETTINGS_EVENT, handler);
  return () => {
    window.removeEventListener('storage', handler);
    window.removeEventListener(SETTINGS_EVENT, handler);
  };
}

function readLocalSetting(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function useLocalSetting(key: string): string {
  return useSyncExternalStore(
    subscribeSettings,
    () => readLocalSetting(key),
    () => '',
  );
}

function buildWordHighlightMap(tableData: TableData[], preprocessSymptoms: string): Map<string, HighlightEntry> {
  const map = new Map<string, HighlightEntry>();

  const addWord = (rawWord: string, hpo: string, type: 'exact' | 'substring' = 'exact') => {
    const word = rawWord.trim();
    if (word.length < 2 || word.length > 20) return;
    const entry = map.get(word);
    if (entry) {
      if (!entry.hpoIds.includes(hpo)) entry.hpoIds.push(hpo);
      if (type === 'exact') entry.type = 'exact';
    } else {
      map.set(word, { hpoIds: [hpo], type });
    }
  };

  for (const row of tableData) {
    const hpo = row.hpo;
    const remark = row.remark || '';
    if (!hpo || !remark || row.definition === 'ERROR' || row.definition === 'NOTFOUND') continue;

    // 表型匹配模式: "匹配词: word1, word2, ..."
    if (remark.startsWith('匹配词:')) {
      remark.replace('匹配词:', '').split(',').forEach(w => addWord(w, hpo, 'exact'));
      continue;
    }

    // LLM模式: remark 形如 "【症状词】→ 匹配理由"
    const bracket = /【([^】]{1,40})】/g;
    let matched = false;
    let m: RegExpExecArray | null;
    while ((m = bracket.exec(remark)) !== null) {
      matched = true;
      addWord(m[1], hpo, 'exact');
    }

    // 兜底：无【】标记时，取 "→" 之前的症状描述
    if (!matched) {
      const head = remark.split(/→|->/)[0];
      if (head && head.length <= 20) addWord(head, hpo, 'exact');
    }
  }

  // 预处理提取的症状词：仅在 remark 中确实出现时关联
  if (preprocessSymptoms) {
    const symptomWords = preprocessSymptoms.split(/[\s、,;:.，。；：]+/).filter(w => w.length > 1);
    for (const w of symptomWords) {
      if (map.has(w)) continue;
      for (const row of tableData) {
        if (row.definition === 'ERROR' || row.definition === 'NOTFOUND') continue;
        const remark = row.remark || '';
        if (remark.includes(w)) {
          addWord(w, row.hpo, 'substring');
        }
      }
    }
  }

  return map;
}

function HomeContent() {
  const [query, setQuery] = useState('');
  const [searchType, setSearchType] = useState<'matcher' | 'searcher'>('matcher');

  const [tableData, setTableData] = useState<TableData[]>(INITIAL_TABLE_DATA);
  const [isLoading, setIsLoading] = useState(false);
  const [streamingLog, setStreamingLog] = useState('');
  const [preprocessSymptoms, setPreprocessSymptoms] = useState('');
  const [elapsedTime, setElapsedTime] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [draftApiUrl, setDraftApiUrl] = useState('');
  const [draftApiKey, setDraftApiKey] = useState('');
  const [draftModel, setDraftModel] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);

  // 通过 useSyncExternalStore 读取持久化设置，避免 SSR 水合不一致与 effect 同步 setState
  const apiUrl = useLocalSetting('apiUrl');
  const apiKey = useLocalSetting('apiKey');
  const model = useLocalSetting('model');

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  const isInitial = tableData.length === 1 && tableData[0].hpo === 'HP:0000001' && tableData[0].remark === '等待查询';
  const wordHighlightMap = useMemo(() => {
    if (isInitial || isLoading) return new Map<string, HighlightEntry>();
    return buildWordHighlightMap(tableData, preprocessSymptoms);
  }, [tableData, preprocessSymptoms, isInitial, isLoading]);

  // 拉取服务端默认模型（环境变量 MODEL）
  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then(res => res.ok ? res.json() : null)
      .then((data: unknown) => {
        if (
          !cancelled &&
          data &&
          typeof data === 'object' &&
          'defaultModel' in data &&
          typeof (data as { defaultModel?: unknown }).defaultModel === 'string'
        ) {
          setDefaultModel((data as { defaultModel: string }).defaultModel);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Escape 关闭设置弹窗（丢弃未保存的草稿）
  useEffect(() => {
    if (!showSettings) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowSettings(false);
        setSettingsError('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSettings]);

  // 当前实际使用的模型：用户设置优先，否则使用服务端默认
  const activeModel = model || defaultModel;

  /** 解析并处理单个 SSE 事件块 */
  const handleSseEvent = useCallback((block: string) => {
    let eventName = '';
    const dataLines: string[] = [];

    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).replace(/^ /, ''));
      }
    }

    if (dataLines.length === 0) return;
    const dataStr = dataLines.join('\n');

    if (eventName === 'stage') {
      try {
        const d = JSON.parse(dataStr) as { stage?: unknown; message?: unknown };
        if (typeof d?.message === 'string') {
          const prefix = typeof d.stage === 'string' ? `[${d.stage}] ` : '';
          setStreamingLog(prev => (prev ? `${prev}\n${prefix}${d.message}` : `${prefix}${d.message}`));
        }
      } catch {
        // 忽略格式异常的事件
      }
    } else if (eventName === 'candidates') {
      try {
        const d = JSON.parse(dataStr) as { count?: unknown };
        if (typeof d?.count === 'number') {
          setStreamingLog(prev => (prev ? `${prev}\n[搜索] 找到 ${d.count} 个候选术语` : `[搜索] 找到 ${d.count} 个候选术语`));
        }
      } catch {
        // 忽略格式异常的事件
      }
    } else if (eventName === 'preprocess') {
      try {
        const d = JSON.parse(dataStr) as { symptoms?: unknown };
        if (typeof d?.symptoms === 'string') {
          setPreprocessSymptoms(d.symptoms);
          if (d.symptoms) {
            setStreamingLog(prev => (prev ? `${prev}\n[预处理] 提取症状: ${d.symptoms}` : `[预处理] 提取症状: ${d.symptoms}`));
          }
        }
      } catch {
        // 忽略格式异常的事件
      }
    } else if (eventName === 'data' || eventName === 'error') {
      try {
        const data = JSON.parse(dataStr) as unknown;
        if (Array.isArray(data) && data.length > 0) {
          setTableData(data as TableData[]);
        }
      } catch {
        console.error('解析结果数据失败');
      }
    }
  }, []);

  // 仅在显式点击搜索时发起请求（保存设置不会自动重跑）
  const handleSearch = useCallback((searchQuery: string) => {
    setQuery(searchQuery);
    if (!searchQuery) {
      setIsLoading(false);
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const currentType = searchType;
    const currentApiUrl = apiUrl;
    const currentApiKey = apiKey;
    const currentModel = model;

    const run = async () => {
      try {
        setIsLoading(true);
        setElapsedTime(0);
        setStreamingLog('');
        setPreprocessSymptoms('');

        const payload: Record<string, string> = {
          type: currentType,
          q: searchQuery,
        };
        if (currentApiUrl) payload.apiUrl = currentApiUrl;
        if (currentApiKey) payload.apiKey = currentApiKey;
        if (currentModel) payload.model = currentModel;

        const res = await fetch('/api/query', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });

        if (!res.ok) {
          let message = `请求失败 (${res.status})`;
          try {
            const err = (await res.json()) as { error?: unknown };
            if (err && typeof err.error === 'string') message = err.error;
          } catch {
            // 响应体不是 JSON，保留默认信息
          }
          throw new Error(message);
        }

        // 表型匹配模式：直接 JSON 响应
        if (currentType === 'searcher') {
          const data = (await res.json()) as unknown;
          if (isMountedRef.current && Array.isArray(data) && data.length > 0) {
            setTableData(data as TableData[]);
          }
          return;
        }

        if (!res.body) {
          throw new Error('响应流不可用');
        }

        // LLM 模式：按 SSE 事件块流式解析（跨 chunk 安全）
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!isMountedRef.current || controller.signal.aborted) {
            await reader.cancel();
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            handleSseEvent(block);
          }
        }

        // 刷新解码器尾部可能残留的多字节 UTF-8 字符
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const block of buffer.split(/\r?\n\r?\n/)) {
            if (block.trim()) handleSseEvent(block);
          }
        }
      } catch (error: unknown) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        if (error instanceof Error && error.name === 'AbortError') return;
        const message = error instanceof Error ? error.message : '查询失败';
        console.error('数据获取失败:', message);
        if (isMountedRef.current) {
          setTableData([{
            hpo: 'HP:0000001',
            name: 'Error',
            chineseName: '搜索错误',
            definition: 'ERROR',
            definitionCn: message,
            confidence: '-',
            remark: '请检查网络或API配置'
          }]);
        }
      } finally {
        if (isMountedRef.current && abortControllerRef.current === controller) {
          setIsLoading(false);
        }
      }
    };

    void run();
  }, [searchType, apiUrl, apiKey, model, handleSseEvent]);

  const handleTypeChange = useCallback((newType: string) => {
    setSearchType(newType === 'searcher' ? 'searcher' : 'matcher');
  }, []);

  const openSettings = useCallback(() => {
    setDraftApiUrl(apiUrl);
    setDraftApiKey(apiKey);
    setDraftModel(model);
    setSettingsError('');
    setShowSettings(true);
  }, [apiUrl, apiKey, model]);

  const closeSettings = useCallback(() => {
    setShowSettings(false);
    setSettingsError('');
  }, []);

  const saveSettings = useCallback(() => {
    const nextApiUrl = draftApiUrl.trim();
    const nextApiKey = draftApiKey.trim();
    const nextModel = draftModel.trim();

    if (nextApiUrl && !nextApiKey) {
      setSettingsError('自定义 API URL 时必须同时填写对应的 API Key');
      return;
    }

    setSettingsError('');
    try {
      localStorage.setItem('apiUrl', nextApiUrl);
      localStorage.setItem('apiKey', nextApiKey);
      localStorage.setItem('model', nextModel);
      window.dispatchEvent(new Event(SETTINGS_EVENT));
    } catch {
      // 隐私模式下 localStorage 可能不可用
    }
    setShowSettings(false);
  }, [draftApiUrl, draftApiKey, draftModel]);

  // 计时器
  useEffect(() => {
    if (!isLoading) return;

    const timer = setInterval(() => {
      setElapsedTime(prev => prev + 1);
    }, 1000);

    return () => clearInterval(timer);
  }, [isLoading]);

  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-100 to-gray-200 dark:from-gray-950 dark:to-gray-900 p-8">
      {/* 右上角按钮组 */}
      <div className="fixed top-8 right-8 flex items-center gap-2 z-50">
        <a
          href="https://github.com/pzweuj/DeepHPO"
          target="_blank"
          rel="noopener noreferrer"
          className="p-2 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
          aria-label="GitHub 仓库"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.237 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
          </svg>
        </a>
        <button
          onClick={openSettings}
          className="p-2 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
          aria-label="设置"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M24 13.616v-3.232c-1.651-.587-2.694-.752-3.219-2.019v-.001c-.527-1.271.1-2.134.847-3.707l-2.285-2.285c-1.561.742-2.433 1.375-3.707.847h-.001c-1.269-.526-1.435-1.576-2.019-3.219h-3.232c-.582 1.635-.749 2.692-2.019 3.219h-.001c-1.271.528-2.132-.098-3.707-.847l-2.285 2.285c.745 1.568 1.375 2.434.847 3.707-.527 1.271-1.584 1.438-3.219 2.02v3.232c1.632.58 2.692.749 3.219 2.019.53 1.282-.114 2.166-.847 3.707l2.285 2.286c1.562-.743 2.434-1.375 3.707-.847h.001c1.27.526 1.436 1.579 2.019 3.219h3.232c.582-1.636.75-2.69 2.027-3.222h.001c1.262-.524 2.12.101 3.698.851l2.285-2.286c-.744-1.563-1.375-2.433-.848-3.706.527-1.271 1.588-1.44 3.221-2.021zm-12 2.384c-2.209 0-4-1.791-4-4s1.791-4 4-4 4 1.791 4 4-1.791 4-4 4z" />
          </svg>
        </button>
      </div>

      {/* 设置对话框 */}
      {showSettings && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeSettings();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-title"
            className="bg-white dark:bg-gray-800 p-6 rounded-lg w-96"
          >
            <h2 id="settings-title" className="text-xl font-bold mb-4">设置 (Anthropic API)</h2>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">API URL</label>
                <input
                  type="text"
                  value={draftApiUrl}
                  onChange={(e) => {
                    setDraftApiUrl(e.target.value);
                    if (settingsError) setSettingsError('');
                  }}
                  placeholder="https://api.deepseek.com/anthropic"
                  className="w-full px-3 py-2 border rounded-lg dark:bg-gray-700 dark:border-gray-600 text-sm"
                />
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Anthropic Messages API 基础地址（填写时需同时提供 API Key）</p>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">API Key</label>
                <input
                  type="password"
                  value={draftApiKey}
                  onChange={(e) => {
                    setDraftApiKey(e.target.value);
                    if (settingsError) setSettingsError('');
                  }}
                  placeholder="sk-xxxxxxxxxxxxxxxx"
                  className="w-full px-3 py-2 border rounded-lg dark:bg-gray-700 dark:border-gray-600 text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Model</label>
                <input
                  type="text"
                  value={draftModel}
                  onChange={(e) => setDraftModel(e.target.value)}
                  placeholder={defaultModel || 'deepseek-v4-pro'}
                  className="w-full px-3 py-2 border rounded-lg dark:bg-gray-700 dark:border-gray-600 text-sm"
                />
              </div>
              {settingsError && (
                <p className="text-xs text-red-600 dark:text-red-400">{settingsError}</p>
              )}
            </div>
            <div className="mt-6 flex justify-end space-x-2">
              <button
                type="button"
                onClick={closeSettings}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600"
              >
                取消
              </button>
              <button
                type="button"
                onClick={saveSettings}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Logo + Info */}
      <div className="flex items-center gap-4 mb-4">
        <h1 className="text-4xl font-bold text-gray-900 dark:text-gray-100">
          DeepHPO
        </h1>
        <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          <span>内容由AI生成，请仔细甄别</span>
          <span className="text-gray-300 dark:text-gray-600">|</span>
          <span>基于 Human Phenotype Ontology (2026-06-06)</span>
          <span className="text-gray-300 dark:text-gray-600">|</span>
          <a
            href="https://hpo.jax.org"
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-500 hover:text-blue-600 dark:text-blue-400 dark:hover:text-blue-300 transition-colors"
          >
            hpo.jax.org
          </a>
          {activeModel && (
            <>
              <span className="text-gray-300 dark:text-gray-600">|</span>
              <span className="inline-flex items-center gap-1">
                <span>模型:</span>
                <code
                  title={model ? '来自本地设置' : '来自服务端环境变量 MODEL'}
                  className="px-1.5 py-0.5 rounded bg-gray-200/70 dark:bg-gray-700/70 text-gray-700 dark:text-gray-200 font-mono text-[11px]"
                >
                  {activeModel}
                </code>
              </span>
            </>
          )}
        </div>
      </div>

      {/* 左右布局：左侧表格，右侧输入框 */}
      <div className="flex gap-6 h-[calc(100vh-140px)]">
        {/* 左侧：结果表格 */}
        <div className="flex-1 min-w-0">
          <Table data={tableData} isLoading={isLoading} />
        </div>

        {/* 右侧：输入框 + 流式进度 */}
        <div className="w-[400px] flex-shrink-0 flex flex-col gap-4">
          <div className="flex-1 min-h-0">
            <SearchBox
              initialQuery={query}
              onSearch={handleSearch}
              isLoading={isLoading}
              searchType={searchType}
              onTypeChange={handleTypeChange}
              elapsedTime={elapsedTime}
              wordMap={wordHighlightMap}
            />
          </div>
          {/* 流式进度日志 */}
          {isLoading && streamingLog && (
            <div className="h-36 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-100 dark:bg-gray-900 p-3 text-xs font-mono whitespace-pre-wrap text-gray-700 dark:text-gray-300">
              {streamingLog}
            </div>
          )}
        </div>
      </div>

    </div>
  );
}
