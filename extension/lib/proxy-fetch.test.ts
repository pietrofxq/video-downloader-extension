import { describe, it, expect, vi } from 'vitest';
import { fetchAsProxyReply } from './proxy-fetch.js';
import { uint8ArrayToBase64 } from './base64.js';

const OPTS = { credentials: 'same-origin' as RequestCredentials, logTag: 'test' };

describe('fetchAsProxyReply', () => {
  it('returns text bodies with forwarded Content-Length', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('#EXTM3U\n', { status: 200, headers: { 'content-length': '8' } }),
    );
    const reply = await fetchAsProxyReply(
      { url: 'https://cdn.example.com/v.m3u8', responseType: 'text' },
      { ...OPTS, fetchImpl },
    );
    expect(reply).toMatchObject({ ok: true, status: 200, body: '#EXTM3U\n', contentLength: 8 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://cdn.example.com/v.m3u8',
      expect.objectContaining({ credentials: 'same-origin', redirect: 'follow' }),
    );
  });

  it('base64-encodes arrayBuffer bodies and forwards Content-Range', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
    const fetchImpl = vi.fn(
      async () =>
        new Response(bytes.slice().buffer, {
          status: 206,
          headers: { 'content-range': 'bytes 0-5/100' },
        }),
    );
    const reply = await fetchAsProxyReply(
      { url: 'https://cdn.example.com/seg1.ts', responseType: 'arrayBuffer' },
      { ...OPTS, fetchImpl },
    );
    expect(reply.ok).toBe(true);
    expect(reply.status).toBe(206);
    expect(reply.body).toBe(uint8ArrayToBase64(bytes));
    expect(reply.contentRange).toBe('bytes 0-5/100');
  });

  it('captures a capped body hint on HTTP errors', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('denied: token scope mismatch'.padEnd(1000, 'x'), { status: 403 }),
    );
    const reply = await fetchAsProxyReply(
      { url: 'https://cdn.example.com/seg1.ts', responseType: 'arrayBuffer' },
      { ...OPTS, fetchImpl },
    );
    expect(reply.ok).toBe(false);
    expect(reply.status).toBe(403);
    expect(reply.error).toContain('fetch 403: denied: token scope mismatch');
    expect(reply.error!.length).toBeLessThanOrEqual('fetch 403: '.length + 512);
  });

  it('maps a thrown fetch (CORS block, network failure) to status 0', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const reply = await fetchAsProxyReply(
      { url: 'https://cdn.example.com/seg1.ts', responseType: 'text' },
      { ...OPTS, fetchImpl },
    );
    expect(reply).toMatchObject({ ok: false, status: 0 });
    expect(reply.error).toContain('Failed to fetch');
  });

  it('rejects a missing url without calling fetch', async () => {
    const fetchImpl = vi.fn();
    const reply = await fetchAsProxyReply(
      { url: undefined as unknown as string, responseType: 'text' },
      { ...OPTS, fetchImpl },
    );
    expect(reply).toMatchObject({ ok: false, status: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
