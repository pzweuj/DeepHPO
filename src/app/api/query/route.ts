import { NextRequest } from 'next/server';
import { searchHPOTerms } from '@/lib/hpoSearch';
import { queryTwoRoundStream } from '@/lib/llmTwoRound';
import { resolveApiConfig, type ApiConfig } from '@/lib/apiConfig';
import logger from '@/lib/logger';
import type { TableData } from '@/types/hpo';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MAX_QUERY_LENGTH = clampInt(process.env.MAX_QUERY_LENGTH, 4000, 1, 20000);
const MAX_BODY_BYTES = Math.max(65_536, MAX_QUERY_LENGTH * 8 + 8192);
const RATE_LIMIT_PER_MINUTE = clampInt(process.env.RATE_LIMIT_PER_MINUTE, 20, 0, 10000);
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const RATE_BUCKET_MAX_ENTRIES = 5000;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** searcher 结果缓存：仅按查询文本键控（不含任何密钥），带 TTL 的 LRU */
const searchCache = new Map<string, { data: TableData[]; expires: number }>();

function getCachedSearch(key: string): TableData[] | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    searchCache.delete(key);
    return null;
  }
  // 命中后移到末尾，实现 LRU
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.data;
}

function setCachedSearch(key: string, data: TableData[]): void {
  // 不缓存错误结果，避免瞬时故障被长时间记住
  if (data.length === 0 || data[0]?.definition === 'ERROR') return;
  searchCache.set(key, { data, expires: Date.now() + CACHE_TTL_MS });
  while (searchCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey === undefined) break;
    searchCache.delete(oldestKey);
  }
}

/** 简单固定窗口限流（进程内） */
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function getClientKey(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.headers.get('x-real-ip')?.trim() || 'unknown';
}

function checkRateLimit(clientKey: string): { allowed: boolean; retryAfter: number } {
  if (RATE_LIMIT_PER_MINUTE <= 0) return { allowed: true, retryAfter: 0 };

  const now = Date.now();
  const bucket = rateBuckets.get(clientKey);

  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(clientKey, { count: 1, resetAt: now + 60_000 });
    if (rateBuckets.size > RATE_BUCKET_MAX_ENTRIES) {
      for (const [key, value] of rateBuckets) {
        if (value.resetAt <= now) rateBuckets.delete(key);
      }
      // 如果仍超出上限，淘汰最早的条目防止内存膨胀
      while (rateBuckets.size > RATE_BUCKET_MAX_ENTRIES) {
        const oldestKey = rateBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        rateBuckets.delete(oldestKey);
      }
    }
    return { allowed: true, retryAfter: 0 };
  }

  if (bucket.count >= RATE_LIMIT_PER_MINUTE) {
    return { allowed: false, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) };
  }

  bucket.count += 1;
  return { allowed: true, retryAfter: 0 };
}

function jsonResponse(
  payload: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function jsonError(message: string, status: number, extraHeaders: Record<string, string> = {}) {
  return jsonResponse({ error: message }, status, extraHeaders);
}

function errorTableData(message: string): TableData[] {
  return [{
    hpo: 'HP:0000001',
    name: 'Error',
    chineseName: '搜索错误',
    definition: 'ERROR',
    definitionCn: message,
    confidence: '-',
    remark: '系统错误'
  }];
}

interface QueryBody {
  type?: unknown;
  q?: unknown;
  apiUrl?: unknown;
  apiKey?: unknown;
  model?: unknown;
}

function readString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

/**
 * 只接受 POST：病历文本放在请求体内，避免进入访问日志 / 浏览器历史
 * 同时避免被跨站 GET（图片/表单）触发而消耗服务端额度
 */
export async function POST(req: NextRequest) {
  if (!req.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return jsonError('请求必须使用 application/json', 415);
  }

  // 先做限流检查，避免大请求体 JSON 解析被滥用
  const rate = checkRateLimit(getClientKey(req));
  if (!rate.allowed) {
    return jsonError('请求过于频繁，请稍后再试', 429, { 'Retry-After': String(rate.retryAfter) });
  }

  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      return jsonError('请求体过大', 413);
    }
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return jsonError('读取请求体失败', 400);
  }

  if (Buffer.byteLength(rawText, 'utf-8') > MAX_BODY_BYTES) {
    return jsonError('请求体过大', 413);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return jsonError('请求体不是合法的 JSON', 400);
  }

  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return jsonError('请求体必须为 JSON 对象', 400);
  }

  const body = parsedBody as QueryBody;

  const type = body.type === 'searcher' ? 'searcher' : body.type === 'matcher' ? 'matcher' : null;
  if (!type) {
    return jsonError('type 参数无效，仅支持 matcher 或 searcher', 400);
  }

  if (typeof body.q !== 'string') {
    return jsonError('q 参数必须为字符串', 400);
  }

  const question = body.q.trim();
  if (!question) {
    return jsonError('请输入临床信息', 400);
  }
  if (question.length > MAX_QUERY_LENGTH) {
    return jsonError(`输入过长，请控制在 ${MAX_QUERY_LENGTH} 字符以内`, 413);
  }

  // 表型匹配模式：纯本地检索，直接返回 JSON
  if (type === 'searcher') {
    const cacheKey = question;
    const cached = getCachedSearch(cacheKey);
    if (cached) {
      return jsonResponse(cached, 200);
    }

    try {
      const data = await searchHPOTerms(question);
      setCachedSearch(cacheKey, data);
      return jsonResponse(data, 200);
    } catch (error) {
      logger.error('Search error:', error);
      return jsonResponse(errorTableData('搜索失败'), 500);
    }
  }

  // LLM 模式：先解析并校验上游配置（禁止自定义 URL 时回退服务端密钥，阻止 SSRF）
  const customApiUrl = readString(body.apiUrl, 2048) || readString(req.headers.get('x-api-url'), 2048);
  const customApiKey = readString(body.apiKey, 512) || readString(req.headers.get('x-api-key'), 512);
  const customModel = readString(body.model, 200) || readString(req.headers.get('x-model'), 200);

  let resolvedConfig: ApiConfig;
  try {
    resolvedConfig = await resolveApiConfig({
      apiUrl: customApiUrl,
      apiKey: customApiKey,
      model: customModel,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'API 配置无效';
    return jsonError(message, 400);
  }

  const stream = queryTwoRoundStream({
    question,
    resolvedConfig,
    signal: req.signal,
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    }
  });
}

export async function GET() {
  return jsonError('请使用 POST 调用该接口', 405, { Allow: 'POST' });
}
