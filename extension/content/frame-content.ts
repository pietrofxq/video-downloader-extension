import { MSG } from '../lib/messages.js';
import { classifyUrl } from '../lib/media-detection.js';
import { fetchAsProxyReply, type ProxyFetchRequest } from '../lib/proxy-fetch.js';

// Runs at document_start in every http(s) frame. Guard against frames whose
// protocol slipped past the manifest match (data:, blob:, javascript:).
if (/^https?:$/.test(location.protocol)) {
  const HOOK_TAG = 'vdl-hook';
  const PAGE_ORIGIN = window.location.origin;
  const SEEN_LIMIT = 500;

  // Bounded LRU-ish dedupe: Sets preserve insertion order, so dropping the
  // first value approximates "oldest". A long-lived SPA (Hotmart Club scrubs
  // through many lessons) can otherwise grow this set unboundedly.
  const seenInFrame = new Set<string>();
  function markSeen(url: string): boolean {
    if (seenInFrame.has(url)) return false;
    if (seenInFrame.size >= SEEN_LIMIT) {
      const oldest = seenInFrame.values().next().value;
      if (oldest !== undefined) seenInFrame.delete(oldest);
    }
    seenInFrame.add(url);
    return true;
  }

  // Bridge from the MAIN-world fetch/XHR hooks (see main-world-hooks.js).
  //
  // No race in practice between the two worlds: the main-world script's only
  // startup work is monkey-patching fetch + XHR.prototype. It does NOT
  // postMessage at startup — those calls fire later when the page makes its
  // own network requests, by which time this addEventListener('message') is
  // installed.
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== PAGE_ORIGIN) return;
    const data = event.data;
    if (!data || data.source !== HOOK_TAG) return;
    const url = typeof data.url === 'string' ? data.url : null;
    if (!url) return;

    // Manifest body capture: the player's fetch already succeeded with the
    // right Origin/Referer, so reuse that body instead of re-fetching from
    // the SW (which gets 403'd by signed-URL CDNs). Bypasses dedupe — the
    // body arrives separately from the URL observation.
    if (data.kind === 'manifest-body' && typeof data.text === 'string') {
      try {
        chrome.runtime
          .sendMessage({
            type: MSG.MANIFEST_BODY,
            payload: { url, text: data.text },
          })
          .catch(() => {});
      } catch {
        // ignore
      }
      return;
    }

    const kind = classifyUrl(url);
    if (!kind) return;
    if (!markSeen(url)) return;
    try {
      chrome.runtime
        .sendMessage({
          type: MSG.MEDIA_URL_DETECTED,
          payload: {
            url,
            kind,
            headers: data.headers,
            source: data.kind, // 'fetch' | 'xhr'
          },
        })
        .catch(() => {});
    } catch {
      // Some sandboxed frames will throw on chrome.runtime access — swallow.
    }
  });

  // PROXY_FETCH handler — the SW asks us (from inside the iframe origin
  // that the player runs in) to fetch a URL on its behalf, so the request
  // goes out with the right Origin/Referer/cookies for signed-URL CDNs.
  chrome.runtime.onMessage.addListener(
    (msg: unknown, _sender, sendResponse: (response: unknown) => void) => {
      if (!msg || typeof msg !== 'object') return false;
      const m = msg as { type?: string; payload?: ProxyFetchRequest };
      if (m.type !== MSG.PROXY_FETCH) return false;
      handleProxyFetch(m.payload ?? ({} as ProxyFetchRequest))
        .then(sendResponse)
        .catch((err: unknown) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            status: 0,
          }),
        );
      return true; // async sendResponse
    },
  );

  // Lifecycle ping (kept from v0.1 for SW visibility).
  try {
    chrome.runtime
      .sendMessage({
        type: MSG.PING,
        payload: { context: 'frame', href: location.href, top: window.top === window },
      })
      .catch(() => {});
  } catch {
    // ignore
  }
}

// credentials: 'same-origin' (the default for content-script fetches) is
// required here. Content scripts in MV3 enforce the page's CORS rules —
// an `include` credentials mode against a cross-origin URL whose server
// sends `Access-Control-Allow-Origin: *` is rejected as a TypeError.
// Hotmart's CDN sends `*`, and its auth is URL-based (hdntl token), so
// omitting cookies costs nothing. CDNs that send no CORS headers at all
// make this fetch throw outright — the offscreen document detects the
// resulting status-0 reply and retries from the extension context
// (offscreen/fetch-fallback.ts), which host permissions exempt from CORS.
function handleProxyFetch(args: ProxyFetchRequest): Promise<unknown> {
  return fetchAsProxyReply(args, { credentials: 'same-origin', logTag: 'frame' });
}
