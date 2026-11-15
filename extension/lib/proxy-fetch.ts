// Shared request/reply shapes + fetch execution for the PROXY_FETCH
// pipeline. Two contexts perform these fetches — the frame content
// script (page-credentialed, subject to the page's CORS policy) and the
// offscreen document's direct fallback (extension-origin, exempt from
// CORS via <all_urls> host permissions). Both must produce byte-for-byte
// identical reply shapes or the downloader's retry/fallback logic can't
// treat them interchangeably, so the execution lives here.

import { uint8ArrayToBase64 } from './base64.js';
import { log } from './log.js';

export interface ProxyFetchRequest {
  url: string;
  headers?: Record<string, string>;
  responseType: 'text' | 'arrayBuffer';
}

export interface ProxyFetchReply {
  ok: boolean;
  status?: number;
  error?: string;
  body?: string;
  /**
   * Selected response headers passed back to the caller. We only forward
   * fields the downloader actually consumes — `Content-Length` and
   * `Content-Range` for the chunked Range path. Anything else would
   * bloat the runtime message and risk hitting the size cap we're
   * trying to dodge.
   */
  contentLength?: number;
  contentRange?: string;
}

export async function fetchAsProxyReply(
  { url, headers, responseType }: ProxyFetchRequest,
  opts: { credentials: RequestCredentials; logTag: string; fetchImpl?: typeof fetch },
): Promise<ProxyFetchReply> {
  if (typeof url !== 'string') return { ok: false, error: 'missing url', status: 0 };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetchImpl(url, {
      credentials: opts.credentials,
      headers: headers ?? {},
      redirect: 'follow',
    });
  } catch (err) {
    // fetch() rejects without a status for CORS blocks, DNS/TLS
    // failures, and mid-transfer resets alike. status 0 is the caller's
    // cue that no HTTP response was obtainable from this context —
    // which is what the offscreen's direct-fetch fallback keys on.
    const message = err instanceof Error ? err.message : String(err);
    log.debug(`[vdl:${opts.logTag}] fetch threw`, { url, responseType, error: message });
    return { ok: false, status: 0, error: `fetch threw: ${message}` };
  }
  if (!res.ok) {
    // Capture the first slice of the response body for diagnostics —
    // signed-URL CDNs (googlevideo, Akamai) sometimes embed a reason
    // code in the body even when the status is bare 403. Cap at 512
    // bytes; we don't want to ship a megabyte error doc back across
    // the message bus.
    let bodyHint = '';
    try {
      const text = await res.text();
      bodyHint = text.slice(0, 512);
    } catch {
      // ignore — body might be already consumed or unreadable
    }
    log.debug(`[vdl:${opts.logTag}] fetch failed`, {
      url,
      status: res.status,
      ms: Math.round(performance.now() - started),
      bodyHint,
    });
    return {
      ok: false,
      status: res.status,
      error: bodyHint ? `fetch ${res.status}: ${bodyHint}` : `fetch ${res.status}`,
    };
  }
  const contentLengthRaw = res.headers.get('content-length');
  const contentLength = contentLengthRaw ? Number(contentLengthRaw) : undefined;
  const contentRange = res.headers.get('content-range') ?? undefined;
  const headerFields = {
    ...(Number.isFinite(contentLength) ? { contentLength: contentLength as number } : {}),
    ...(contentRange ? { contentRange } : {}),
  };
  let body: string;
  let bytes: number;
  if (responseType === 'arrayBuffer') {
    const buf = await res.arrayBuffer();
    bytes = buf.byteLength;
    body = uint8ArrayToBase64(new Uint8Array(buf));
  } else {
    body = await res.text();
    bytes = body.length;
  }
  log.debug(`[vdl:${opts.logTag}] fetch ok`, {
    url,
    status: res.status,
    bytes,
    ms: Math.round(performance.now() - started),
  });
  return { ok: true, status: res.status, body, ...headerFields };
}
