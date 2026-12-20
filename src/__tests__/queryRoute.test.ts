import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/query/route';

function makePostRequest(
  body: string,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest('http://localhost/api/query', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
      ...headers,
    },
    body,
  });
}

describe('/api/query route', () => {
  it('rejects GET with 405 and Allow: POST', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  it('rejects non-JSON Content-Type with 415', async () => {
    const req = new NextRequest('http://localhost/api/query', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    const res = await POST(req);
    expect(res.status).toBe(415);
  });

  it('rejects null/array JSON bodies with 400 instead of 500', async () => {
    const nullRes = await POST(makePostRequest('null'));
    expect(nullRes.status).toBe(400);

    const arrRes = await POST(makePostRequest('[]'));
    expect(arrRes.status).toBe(400);
  });

  it('rejects invalid type, empty query, and overly long query', async () => {
    const badType = await POST(makePostRequest(JSON.stringify({ type: 'invalid', q: '头晕' })));
    expect(badType.status).toBe(400);

    const emptyQ = await POST(makePostRequest(JSON.stringify({ type: 'searcher', q: '   ' })));
    expect(emptyQ.status).toBe(400);

    const longQ = await POST(
      makePostRequest(JSON.stringify({ type: 'searcher', q: '痛'.repeat(4001) })),
    );
    expect(longQ.status).toBe(413);
  });

  it('rejects matcher requests specifying custom apiUrl without apiKey', async () => {
    const res = await POST(
      makePostRequest(
        JSON.stringify({
          type: 'matcher',
          q: '头晕',
          apiUrl: 'https://1.1.1.1/anthropic',
        }),
      ),
    );
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain('API Key');
  });

  it('returns HPO results for searcher mode with no-store Cache-Control', async () => {
    const res = await POST(
      makePostRequest(JSON.stringify({ type: 'searcher', q: 'HP:0000002' })),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = (await res.json()) as Array<{ hpo: string }>;
    expect(data[0]?.hpo).toBe('HP:0000002');
  });
});
