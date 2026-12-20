import { describe, expect, it } from 'vitest';
import { redactString, redactValue } from '@/lib/logger';

describe('logger redaction', () => {
  it('redacts API keys, bearer tokens, URL credentials, and key-value secrets', () => {
    const raw =
      'Failed calling https://admin:superpass@api.example.com with Bearer eyJhbGciOiJIUzI1NiJ9 and sk-ant-api03-1234567890abcdef and api_key="secret123"';
    const redacted = redactString(raw);

    expect(redacted).not.toContain('superpass');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('sk-ant-api03-1234567890abcdef');
    expect(redacted).not.toContain('secret123');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('[REDACTED_KEY]');
  });

  it('redacts nested object secrets and handles circular references', () => {
    const obj: Record<string, unknown> = {
      status: 500,
      headers: {
        'x-api-key': 'sk-1234567890abcdef',
        authorization: 'Bearer tok_abcdefghij',
      },
    };
    obj.self = obj;

    const result = redactValue(obj) as Record<string, unknown>;
    const headers = result.headers as Record<string, unknown>;
    expect(headers['x-api-key']).toBe('[REDACTED]');
    expect(headers.authorization).toBe('[REDACTED]');
    expect(result.self).toBe('[Circular]');
  });

  it('redacts Error instances cleanly', () => {
    const err = new Error('Upstream rejected sk-testkey1234567890');
    const result = redactValue(err);
    expect(typeof result).toBe('string');
    expect(result).not.toContain('sk-testkey1234567890');
    expect(result).toContain('[REDACTED_KEY]');
  });
});
