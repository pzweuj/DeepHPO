import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeUpstreamUrl,
  clearValidatedUrlCache,
  createRequestSignal,
  isPrivateIp,
  normalizeApiUrl,
  resolveApiConfig,
  safeUpstreamFetch,
} from '@/lib/apiConfig';

describe('apiConfig', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    clearValidatedUrlCache();
    vi.restoreAllMocks();
  });

  describe('normalizeApiUrl', () => {
    it('strips trailing slashes and /v1/messages suffix', () => {
      expect(normalizeApiUrl('https://api.example.com/anthropic/v1/messages/')).toBe(
        'https://api.example.com/anthropic',
      );
      expect(normalizeApiUrl('https://api.example.com///')).toBe('https://api.example.com');
    });

    it('rejects non-http protocols and embedded credentials', () => {
      expect(() => normalizeApiUrl('file:///etc/passwd')).toThrow('仅支持 http/https');
      expect(() => normalizeApiUrl('ftp://example.com')).toThrow('仅支持 http/https');
      expect(() => normalizeApiUrl('https://user:pass@example.com')).toThrow('用户名或密码');
      expect(() => normalizeApiUrl('not-a-url')).toThrow('格式无效');
    });
  });

  describe('isPrivateIp', () => {
    it('blocks private, loopback, metadata, CGNAT, and reserved IPv4 addresses', () => {
      const blocked = [
        '0.0.0.0',
        '10.0.0.1',
        '127.0.0.1',
        '100.64.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '192.168.1.1',
        '198.18.0.1',
        '224.0.0.1',
      ];
      for (const ip of blocked) {
        expect(isPrivateIp(ip), ip).toBe(true);
      }
      expect(isPrivateIp('8.8.8.8')).toBe(false);
      expect(isPrivateIp('1.1.1.1')).toBe(false);
    });

    it('blocks private IPv6 including hex IPv4-mapped and fe80::/10 ranges', () => {
      const blocked = [
        '::',
        '::1',
        '0:0:0:0:0:0:0:1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
        '64:ff9b::127.0.0.1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'febf::1',
        'ff02::1',
      ];
      for (const ip of blocked) {
        expect(isPrivateIp(ip), ip).toBe(true);
      }
      expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
    });
  });

  describe('resolveApiConfig & SSRF', () => {
    it('forbids custom apiUrl without custom apiKey even when server API_KEY is configured', async () => {
      process.env.API_KEY = 'sk-server-secret-key';
      await expect(
        resolveApiConfig({ apiUrl: 'https://8.8.8.8/anthropic', apiKey: '' }),
      ).rejects.toThrow('必须同时提供 API Key');
    });

    it('blocks localhost, metadata IP, and IPv4-mapped IPv6 SSRF targets', async () => {
      delete process.env.ALLOW_PRIVATE_API_URL;
      await expect(assertSafeUpstreamUrl('http://localhost:8080')).rejects.toThrow();
      await expect(assertSafeUpstreamUrl('http://127.0.0.1:8080')).rejects.toThrow();
      await expect(assertSafeUpstreamUrl('http://169.254.169.254')).rejects.toThrow();
      await expect(assertSafeUpstreamUrl('http://[::ffff:127.0.0.1]')).rejects.toThrow();
      await expect(assertSafeUpstreamUrl('http://[::1]:8080')).rejects.toThrow();
    });

    it('allows explicit public IP custom endpoint with custom key', async () => {
      delete process.env.ALLOW_PRIVATE_API_URL;
      const cfg = await resolveApiConfig({
        apiUrl: 'https://1.1.1.1/anthropic/v1/messages',
        apiKey: 'sk-custom-key-123456',
        model: 'custom-model',
      });
      expect(cfg).toEqual({
        apiUrl: 'https://1.1.1.1/anthropic',
        token: 'sk-custom-key-123456',
        model: 'custom-model',
      });
    });

    it('rejects overly long model names', async () => {
      process.env.API_KEY = 'sk-server-secret-key';
      process.env.API_URL = 'https://1.1.1.1/anthropic';
      await expect(resolveApiConfig({ model: 'm'.repeat(201) })).rejects.toThrow('模型名称过长');
    });
  });

  describe('safeUpstreamFetch', () => {
    it('disables redirects and rejects 3xx responses', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(null, {
          status: 307,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      await expect(safeUpstreamFetch('https://1.1.1.1/v1/messages')).rejects.toThrow('重定向');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://1.1.1.1/v1/messages',
        expect.objectContaining({ redirect: 'manual' }),
      );
    });

    it('returns non-redirect responses intact', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 })));
      const res = await safeUpstreamFetch('https://1.1.1.1/v1/messages');
      expect(res.status).toBe(200);
    });
  });

  describe('createRequestSignal', () => {
    it('aborts when external signal aborts', () => {
      const external = new AbortController();
      const reqSig = createRequestSignal(5000, external.signal);
      expect(reqSig.signal.aborted).toBe(false);
      external.abort();
      expect(reqSig.signal.aborted).toBe(true);
      reqSig.cleanup();
    });

    it('aborts on timeout', async () => {
      const reqSig = createRequestSignal(20);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(reqSig.signal.aborted).toBe(true);
      reqSig.cleanup();
    });
  });
});
