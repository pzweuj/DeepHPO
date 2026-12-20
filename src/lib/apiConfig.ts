/**
 * 上游 API 配置解析与安全校验（服务端专用）
 * - 自定义 API URL 必须同时提供自定义 API Key，禁止回退到服务端密钥
 * - 校验 URL 协议，阻止访问内网/回环/链路本地/保留地址（SSRF）
 * - 禁止跟随 HTTP 重定向，防止 3xx 跳转绕过 SSRF 校验
 * - 统一处理超时与外部取消信号
 */

import dns from 'node:dns/promises';
import net from 'node:net';

export interface ApiConfig {
  token: string;
  apiUrl: string;
  model: string;
}

export interface ApiConfigInput {
  apiUrl?: string;
  apiKey?: string;
  model?: string;
}

const DEFAULT_API_URL = 'https://api.deepseek.com/anthropic';
const DEFAULT_MODEL = 'deepseek-v4-pro';
const URL_CHECK_TTL_MS = 60 * 1000;
const validatedUrls = new Map<string, number>();

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  return (
    a === 0 ||                                      // 0.0.0.0/8 (This network)
    a === 10 ||                                     // 10.0.0.0/8 (RFC1918)
    a === 127 ||                                    // 127.0.0.0/8 (Loopback)
    (a === 100 && b >= 64 && b <= 127) ||           // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254) ||                     // 169.254.0.0/16 (Link-local / Cloud metadata)
    (a === 172 && b >= 16 && b <= 31) ||            // 172.16.0.0/12 (RFC1918)
    (a === 192 && b === 0 && c === 0) ||            // 192.0.0.0/24 (IETF Protocol)
    (a === 192 && b === 0 && c === 2) ||            // 192.0.2.0/24 (TEST-NET-1)
    (a === 192 && b === 168) ||                     // 192.168.0.0/16 (RFC1918)
    (a === 198 && (b === 18 || b === 19)) ||        // 198.18.0.0/15 (Benchmarking)
    (a === 198 && b === 51 && c === 100) ||         // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) ||          // 203.0.113.0/24 (TEST-NET-3)
    a >= 224                                        // 224.0.0.0/4+ (Multicast / Reserved)
  );
}

/** 将 IPv6 地址（含 :: 压缩与末尾点分 IPv4）展开为 8 个 16-bit 整数 */
function parseIpv6ToGroups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const raw = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);

  // 处理尾部 IPv4，如 ::ffff:127.0.0.1
  let normalized = raw;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groupsStr: string[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groupsStr = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groupsStr = left;
  }

  const groups: number[] = [];
  for (const g of groupsStr) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function groupsToIpv4(high: number, low: number): string {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

export function isPrivateIp(ip: string): boolean {
  const normalized = ip.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(normalized)) return isPrivateIpv4(normalized);

  if (net.isIPv6(normalized)) {
    const g = parseIpv6ToGroups(normalized);
    if (!g) return true;

    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

    // IPv4-compatible IPv6 ::a.b.c.d
    if (allZeroPrefix6 && (g[6] !== 0 || g[7] > 1)) {
      return isPrivateIpv4(groupsToIpv4(g[6], g[7]));
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96 (包括十六进制形式 ::ffff:7f00:1)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4(groupsToIpv4(g[6], g[7]));
    }

    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4(groupsToIpv4(g[6], g[7]));
    }

    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1)) {
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateIpv4(groupsToIpv4(g[6], g[7]));
      }
      return true;
    }

    // 100::/64 (Discard-Only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001:db8::/32 (Documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // fc00::/7 (Unique Local Address: fc00..fdff)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local: fe80..febf)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated site-local)
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}

/** 规范化 API 基础地址：去除尾部斜杠、误粘贴的 /v1/messages，拒绝非 http(s) 或带凭据的 URL */
export function normalizeApiUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('API URL未配置');
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('API URL格式无效');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('API URL仅支持 http/https 协议');
  }
  if (url.username || url.password) {
    throw new Error('API URL不允许包含用户名或密码');
  }

  url.hash = '';
  url.search = '';

  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/v1/messages')) {
    pathname = pathname.slice(0, -'/v1/messages'.length);
  }
  pathname = pathname.replace(/\/+$/, '');
  url.pathname = pathname || '';

  return url.toString().replace(/\/+$/, '');
}

/** 构建 Anthropic Messages API 端点 */
export function messagesEndpoint(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/, '')}/v1/messages`;
}

/** 校验目标地址不是内网/回环/链路本地/保留地址（可用 ALLOW_PRIVATE_API_URL=true 显式放开自建内网服务） */
export async function assertSafeUpstreamUrl(apiUrl: string): Promise<void> {
  if (process.env.ALLOW_PRIVATE_API_URL === 'true') return;

  const now = Date.now();
  const cachedUntil = validatedUrls.get(apiUrl);
  if (cachedUntil && cachedUntil > now) return;

  const url = new URL(apiUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('API URL不允许指向本机或内网地址');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error('API URL不允许指向内网/回环地址');
    }
  } else {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await dns.lookup(host, { all: true, verbatim: true });
    } catch {
      throw new Error('无法解析 API URL 主机名');
    }
    if (addresses.length === 0 || addresses.some(a => isPrivateIp(a.address))) {
      throw new Error('API URL解析到内网/回环地址，已拒绝');
    }
  }

  if (validatedUrls.size > 500) {
    validatedUrls.clear();
  }
  validatedUrls.set(apiUrl, now + URL_CHECK_TTL_MS);
}

/** 清除 URL 校验缓存（主要用于测试） */
export function clearValidatedUrlCache(): void {
  validatedUrls.clear();
}

/** 解析并校验最终使用的 API 配置 */
export async function resolveApiConfig(custom?: ApiConfigInput): Promise<ApiConfig> {
  const customUrlRaw = custom?.apiUrl?.trim() || '';
  const customKey = custom?.apiKey?.trim() || '';
  const customModel = custom?.model?.trim() || '';

  let apiUrl: string;
  let token: string;

  if (customUrlRaw) {
    // 安全关键：允许自定义 URL 时，必须使用同一请求方提供的 Key，绝不回退到服务端 Key
    if (!customKey) {
      throw new Error('自定义 API URL 时必须同时提供 API Key');
    }
    apiUrl = normalizeApiUrl(customUrlRaw);
    token = customKey;
  } else {
    token = customKey || process.env.API_KEY || '';
    apiUrl = normalizeApiUrl(process.env.API_URL || DEFAULT_API_URL);
    if (!token) {
      throw new Error('API Key未配置');
    }
  }

  if (customModel.length > 200) {
    throw new Error('模型名称过长');
  }
  const model = customModel || process.env.MODEL || DEFAULT_MODEL;

  await assertSafeUpstreamUrl(apiUrl);

  return { token, apiUrl, model };
}

/**
 * 安全的上游 fetch：禁用 HTTP 重定向，防止攻击者通过 3xx 跳转到内网/元数据服务绕过 SSRF 校验
 */
export async function safeUpstreamFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    redirect: 'manual',
  });

  if (response.status >= 300 && response.status < 400) {
    // 消耗/取消响应体，释放底层连接
    await response.body?.cancel().catch(() => {});
    throw new Error(`上游 API 返回重定向 (${response.status})，出于安全策略已拒绝`);
  }

  return response;
}

/**
 * 创建带超时与外部取消信号的 AbortController
 */
export function createRequestSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('上游请求超时'));
  }, timeoutMs);

  const onAbort = () => {
    controller.abort(external?.reason ?? new Error('请求已取消'));
  };

  if (external) {
    if (external.aborted) {
      onAbort();
    } else {
      external.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}
