// Direct-fetch fallback for CDNs the frame proxy cannot reach.
//
// The frame-proxied fetch (AGENTS.md §15/§17) runs under the page's CORS
// policy, and some CDNs send no Access-Control-Allow-Origin at all — the
// site's own <video>/<img> loads are no-cors and never notice, but a
// programmatic fetch is blocked with a thrown TypeError (status 0 in the
// proxy reply). The offscreen document is extension-origin and its
// fetches are exempt from CORS via <all_urls> host permissions, so a
// status-0 frame failure is retried directly from here. HTTP-level
// failures (403 token expiry, referer-gated CDNs) never trigger the
// fallback — those come back with a real status and are meaningful.

import { log } from '../lib/log.js';
import { hostOf } from '../lib/settings.js';
import { fetchAsProxyReply, type ProxyFetchReply } from '../lib/proxy-fetch.js';
import type { ProxyFetch, ProxyFetchPayload } from './downloader.js';

// Hosts where the frame proxy died at the network layer and the direct
// fetch succeeded. Later fetches for the same host skip the doomed frame
// attempt: a CORS-blocked GET still transfers the whole body before the
// page is denied access to it, so proxy-first on every segment would
// download the video twice. Module-level so the memo survives across
// downloads within the offscreen document's lifetime.
const defaultDirectFirstHosts = new Set<string>();

function isNetworkLevelFailure(reply: ProxyFetchReply | undefined): boolean {
  if (!reply) return true;
  if (reply.ok) return false;
  return !reply.status || reply.status === 0;
}

export function withDirectFetchFallback(
  viaFrame: ProxyFetch,
  opts: { fetchImpl?: typeof fetch; directFirstHosts?: Set<string> } = {},
): ProxyFetch {
  const directFirstHosts = opts.directFirstHosts ?? defaultDirectFirstHosts;

  // CORS never applies to this fetch, so 'include' cannot hit the
  // ACAO-*/credentials clash that forces the frame path down to
  // 'same-origin' — and it keeps cookie-authenticated CDNs working
  // without the page's help.
  const direct = (payload: ProxyFetchPayload): Promise<ProxyFetchReply> =>
    fetchAsProxyReply(
      { url: payload.url, headers: payload.headers, responseType: payload.responseType },
      { credentials: 'include', logTag: 'offscreen-direct', fetchImpl: opts.fetchImpl },
    );

  return async (payload) => {
    const host = hostOf(payload.url);
    if (host && directFirstHosts.has(host)) {
      const reply = await direct(payload);
      if (reply.ok || !isNetworkLevelFailure(reply)) return reply;
      // Direct-first stopped working at the network layer — give the
      // frame path another chance rather than failing the segment.
      return viaFrame(payload);
    }

    const frameReply = await viaFrame(payload);
    if (frameReply.ok || !isNetworkLevelFailure(frameReply)) return frameReply;

    const directReply = await direct(payload);
    if (directReply.ok) {
      if (host && !directFirstHosts.has(host)) {
        directFirstHosts.add(host);
        log.info(
          '[offscreen] frame fetch failed at the network layer (CORS-less CDN?); ' +
            'direct extension-context fetch succeeded — going direct-first for this host',
          { host },
        );
      }
      return directReply;
    }
    // Both paths failed. Prefer the direct reply's status — a real HTTP
    // code beats the frame's opaque status 0 — but keep both error
    // strings; this is the line a bug report will hinge on.
    return {
      ...directReply,
      error: `frame: ${frameReply.error ?? 'unknown'}; direct: ${directReply.error ?? 'unknown'}`,
    };
  };
}
