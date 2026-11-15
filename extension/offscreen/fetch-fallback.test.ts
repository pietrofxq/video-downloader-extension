import { describe, it, expect, vi } from 'vitest';
import { withDirectFetchFallback } from './fetch-fallback.js';
import type { ProxyFetchPayload, ProxyFetchReply } from './downloader.js';

const PAYLOAD: ProxyFetchPayload = {
  tabId: 1,
  frameId: 0,
  url: 'https://cdn77-image.example.com/5/7905/1.ts',
  responseType: 'text',
};

const frameOk: ProxyFetchReply = { ok: true, status: 200, body: 'frame-bytes' };
const frameCorsBlocked: ProxyFetchReply = {
  ok: false,
  status: 0,
  error: 'fetch threw: Failed to fetch',
};

function directFetchImpl(body = 'direct-bytes'): typeof fetch {
  return vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
}

function failingFetchImpl(): typeof fetch {
  return vi.fn(async () => {
    throw new TypeError('Failed to fetch');
  }) as unknown as typeof fetch;
}

describe('withDirectFetchFallback', () => {
  it('returns the frame reply when it succeeds, without a direct attempt', async () => {
    const viaFrame = vi.fn(async () => frameOk);
    const fetchImpl = directFetchImpl();
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl,
      directFirstHosts: new Set(),
    });
    expect(await proxyFetch(PAYLOAD)).toEqual(frameOk);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not fall back on HTTP-level failures (403 stays meaningful)', async () => {
    const gated: ProxyFetchReply = { ok: false, status: 403, error: 'fetch 403' };
    const viaFrame = vi.fn(async () => gated);
    const fetchImpl = directFetchImpl();
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl,
      directFirstHosts: new Set(),
    });
    expect(await proxyFetch(PAYLOAD)).toEqual(gated);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retries a status-0 frame failure directly and memoizes the host', async () => {
    const viaFrame = vi.fn(async () => frameCorsBlocked);
    const memo = new Set<string>();
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl: directFetchImpl(),
      directFirstHosts: memo,
    });

    const first = await proxyFetch(PAYLOAD);
    expect(first.ok).toBe(true);
    expect(first.body).toBe('direct-bytes');
    expect(viaFrame).toHaveBeenCalledTimes(1);
    expect(memo.has('cdn77-image.example.com')).toBe(true);

    // Second fetch for the same host skips the doomed frame attempt.
    const second = await proxyFetch(PAYLOAD);
    expect(second.ok).toBe(true);
    expect(viaFrame).toHaveBeenCalledTimes(1);
  });

  it('treats a reply with no status (proxy unreachable) as network-level', async () => {
    const viaFrame = vi.fn(async () => ({ ok: false, error: 'proxy unreachable: no frame' }));
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl: directFetchImpl(),
      directFirstHosts: new Set(),
    });
    expect((await proxyFetch(PAYLOAD)).ok).toBe(true);
  });

  it('combines both errors when frame and direct both fail', async () => {
    const viaFrame = vi.fn(async () => frameCorsBlocked);
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl: failingFetchImpl(),
      directFirstHosts: new Set(),
    });
    const reply = await proxyFetch(PAYLOAD);
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('frame:');
    expect(reply.error).toContain('direct:');
  });

  it('falls back to the frame when a direct-first host stops working', async () => {
    const viaFrame = vi.fn(async () => frameOk);
    const proxyFetch = withDirectFetchFallback(viaFrame, {
      fetchImpl: failingFetchImpl(),
      directFirstHosts: new Set(['cdn77-image.example.com']),
    });
    expect(await proxyFetch(PAYLOAD)).toEqual(frameOk);
    expect(viaFrame).toHaveBeenCalledTimes(1);
  });
});
