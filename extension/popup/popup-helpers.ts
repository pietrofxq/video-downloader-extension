// Pure helpers extracted from popup.ts so unit tests can exercise the
// quality picker / variant URL routing logic without spinning up a DOM
// or chrome.* mocks. The popup module itself has top-level side
// effects (chrome.runtime.connect, document queries) that would fire
// on import.
//
// Anything that's a pure transform from (MediaEntry + DownloadState +
// user input) → output belongs here. DOM rendering, message dispatch,
// and side-effecting wiring stay in popup.ts.

import { classifyUrl } from '../lib/media-detection.js';
import type { DefaultQuality } from '../lib/settings.js';
import type { AudioTrack, DownloadState, HlsVariant, MediaEntry } from '../lib/types.ts';

/**
 * True iff this variant can ride the project's stream-copy muxer.
 * Progressive + HLS variants always pass. DASH (YouTube adaptive)
 * variants need (a) a paired audio stream and (b) an AVC codec —
 * VP9-in-webm and AV1-in-cmaf can't be re-wrapped into mp4 without
 * re-encoding, which the project rules out.
 *
 * The popup uses this to FILTER VP9 / AV1 / video-only variants OUT
 * of the quality dropdown entirely (v0.11.3 follow-up — earlier
 * iterations labeled them "— not supported" but that made the first
 * option in the picker sometimes unselectable noise).
 *
 * v0.11.5 Phase B: AV1 (`av01.*`) joined AVC as a muxable codec.
 * YouTube serves AV1 in fragmented MP4 with the same box layout as
 * AVC — only the sample entry FOURCC inside trak.mdia.minf.stbl.stsd
 * differs (`av01` vs `avc1`), and combineFmp4 passes that subtree
 * through verbatim. So no muxer changes were needed alongside this
 * filter loosening — Chrome / VLC / QuickTime all play av01-in-mp4.
 *
 * VP9 (`vp09.*`) stays rejected because YouTube serves it in
 * fragmented WebM, not ISOBMFF — needs a different muxer (Phase C).
 */
export function isVariantDownloadable(v: HlsVariant): boolean {
  const kind = classifyUrl(v.url);
  if (kind !== 'dash') return true;
  if (!v.pairedAudioUrl) return false;
  // codecs is RFC 6381 (e.g. `avc1.640028`, `vp09.00.50.08`,
  // `av01.0.05M.08`). Empty / null is treated as unknown — assume
  // muxable rather than hide the variant entirely.
  const codecs = v.codecs ?? '';
  if (!codecs) return true;
  return /^avc1\./i.test(codecs) || /^av01\./i.test(codecs);
}

/**
 * URL the row's badges (size / duration) should describe. Three cases:
 *
 *  1. A download is already running for this entry — use the
 *     `variantUrl` the SW recorded at click time. Pinning to this
 *     means the size badge doesn't visibly "revert" from the user's
 *     pick to variants[0] (highest bandwidth) when the dropdown is
 *     replaced by the in-progress UI. That false-positive was the
 *     v0.11.3 quality-picker regression report.
 *  2. Entry is a media playlist (single bitrate) — `entry.url` IS
 *     the playable URL.
 *  3. Master playlist with parsed variants — first variant after
 *     `filterDownloadableVariants` (resolution-desc, then bandwidth-desc)
 *     so the badge matches the dropdown's default-selected option.
 *     Without this alignment the badge could describe a VP9 variant
 *     while the dropdown was actually showing AVC selected.
 *
 * Falls back to `entry.url` when none of the above apply (manifest
 * not parsed yet — the row's Download button stays disabled until
 * variants land).
 */
export function pickDisplayVariantUrl(
  entry: MediaEntry,
  downloadState: DownloadState | null | undefined,
): string {
  if (downloadState?.variantUrl) return downloadState.variantUrl;
  if (entry.isMaster === false) return entry.url;
  if (Array.isArray(entry.variants) && entry.variants.length > 0) {
    const sorted = filterDownloadableVariants(entry.variants);
    if (sorted.length > 0) return sorted[0].url;
    return entry.variants[0].url;
  }
  return entry.url;
}

/**
 * Click-time resolution of which URL the SW should download. Returns
 * null when the row isn't ready (a master playlist whose variants
 * haven't been parsed yet — the Download button is disabled in that
 * case, but defending against the race here is cheap insurance).
 */
export function pickDownloadVariantUrl(
  entry: MediaEntry,
  chosenSelectValue: string | undefined,
): string | null {
  if (typeof chosenSelectValue === 'string' && /^https?:/.test(chosenSelectValue)) {
    return chosenSelectValue;
  }
  // Single-URL entries — a confirmed media playlist or a progressive
  // file (no manifest at all) — download the entry's own URL.
  if (entry.isMaster === false || entry.kind === 'progressive') return entry.url;
  return null;
}

/**
 * Friendly codec name for the quality dropdown. YouTube videos
 * routinely ship the same resolution in both AVC and AV1; without
 * the codec in the label, "1440p (12 Mbps)" and "1440p (5 Mbps)"
 * look like the same option to a quick glance, and users pick the
 * wrong one. Returns '' for codecs we don't have a friendly name
 * for (the caller falls back to bandwidth as the disambiguator).
 */
function codecLabel(codecs: string | null): string {
  if (!codecs) return '';
  if (/^avc1\./i.test(codecs)) return 'H.264';
  if (/^av01\./i.test(codecs)) return 'AV1';
  if (/^vp09\./i.test(codecs)) return 'VP9';
  return '';
}

/** Read the height from a "WxH" resolution string. 0 if absent / unparsed. */
function variantHeight(v: HlsVariant): number {
  if (!v.resolution) return 0;
  const m = /x(\d+)/.exec(v.resolution);
  return m ? Number(m[1]) : 0;
}

/**
 * Format a HlsVariant for display in the quality picker dropdown.
 * Includes the codec name when known so AVC vs AV1 at the same
 * resolution are distinguishable at a glance.
 */
export function formatVariant(v: HlsVariant): string {
  const resPart = v.resolution?.includes('x')
    ? `${v.resolution.split('x')[1]}p`
    : v.resolution || '';
  const bwPart = v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '';
  const codec = codecLabel(v.codecs);
  const head = [resPart, codec].filter(Boolean).join(' ');
  if (head && bwPart) return `${head} (${bwPart})`;
  return head || bwPart || 'variant';
}

/**
 * Reduce an entry's variant list to what the dropdown should show
 * and the order it should appear in.
 *
 * Filtering: anything unmuxable today (VP9 in WebM, adaptive
 * without paired audio).
 *
 * Sorting: resolution descending first, then bandwidth descending
 * within each resolution. Avoids the post-Phase-B confusion where
 * `1440p AV1 (5 Mbps)` would land between `1080p AVC (4.5 Mbps)`
 * and `720p AVC (1.5 Mbps)` in a pure bandwidth-sorted list — the
 * user would have to scan past 1080p to find a second 1440p.
 */
export function filterDownloadableVariants(variants: readonly HlsVariant[]): HlsVariant[] {
  return variants
    .filter(isVariantDownloadable)
    .slice()
    .sort((a, b) => {
      const dh = variantHeight(b) - variantHeight(a);
      if (dh !== 0) return dh;
      return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
    });
}

// Statuses that mean a download is still working. Everything else
// (saved / error / canceled) is terminal.
const ACTIVE_DOWNLOAD_STATUSES: ReadonlySet<string> = new Set(['queued', 'pending', 'progress']);

export function isActiveDownload(state: DownloadState): boolean {
  return ACTIVE_DOWNLOAD_STATUSES.has(state.status);
}

/** 0 = in progress, 1 = downloadable (not started, failed or canceled), 2 = saved. */
export type DisplayTier = 0 | 1 | 2;

export function displayTier(state: DownloadState | null | undefined): DisplayTier {
  if (!state) return 1;
  if (isActiveDownload(state)) return 0;
  return state.status === 'saved' ? 2 : 1;
}

/**
 * Order popup rows (this tab's entries and other tabs' downloads alike) by
 * tier: in progress first (running before queued), then downloadable, then
 * saved. Within a tier, rows with a download come newest-first; rows without
 * one keep their input order after them.
 */
export function sortRowsForDisplay<T>(
  rows: readonly T[],
  stateOf: (row: T) => DownloadState | null | undefined,
): T[] {
  return rows.slice().sort((ra, rb) => {
    const a = stateOf(ra);
    const b = stateOf(rb);
    const tier = displayTier(a) - displayTier(b);
    if (tier !== 0) return tier;
    if (!a || !b) return (a ? 0 : 1) - (b ? 0 : 1);
    const queued = (a.status === 'queued' ? 1 : 0) - (b.status === 'queued' ? 1 : 0);
    if (queued !== 0) return queued;
    return b.startedAt - a.startedAt;
  });
}

/** Variant closest to a target height: exact, else largest ≤ target, else smallest. */
function closestByHeight(
  downloadable: readonly HlsVariant[],
  target: number,
): HlsVariant | undefined {
  let largestAtMost: HlsVariant | undefined; // list is height-desc, so first ≤ target wins
  for (const v of downloadable) {
    const h = variantHeight(v);
    if (h === target) return v;
    if (h <= target && !largestAtMost) largestAtMost = v;
  }
  return largestAtMost ?? downloadable[downloadable.length - 1];
}

/**
 * Pick which variant URL the quality dropdown should pre-select.
 * `downloadable` must be the output of filterDownloadableVariants (sorted
 * by height desc).
 *
 * Priority: the user's last manually-picked height (sticky) wins when set
 * and any variant exists; otherwise the explicit default-quality
 * preference applies — 'highest'/'ask' take the top variant, a numeric
 * preference takes the closest available height. Returns null for an empty
 * list.
 */
export function pickPreferredVariantUrl(
  downloadable: readonly HlsVariant[],
  preference: DefaultQuality,
  lastPickedHeight?: number | null,
): string | null {
  if (downloadable.length === 0) return null;
  if (typeof lastPickedHeight === 'number' && lastPickedHeight > 0) {
    return (closestByHeight(downloadable, lastPickedHeight) ?? downloadable[0]).url;
  }
  if (preference === 'highest' || preference === 'ask') return downloadable[0].url;
  const target = parseInt(preference, 10); // '1080p' → 1080
  if (!Number.isFinite(target)) return downloadable[0].url;
  return (closestByHeight(downloadable, target) ?? downloadable[0]).url;
}

/**
 * Classify what the quality picker should show for an entry. Centralizes
 * the decision so the popup render and the "Loading…" watchdog agree, and
 * so each state is unit-testable:
 *
 *  - `parse-error`  — manifest fetch/parse failed (carries the reason).
 *  - `variants`     — one or more downloadable qualities (carries them).
 *  - `no-supported` — has variants but none are muxable (VP9/AV1-only, …).
 *  - `single`       — a confirmed single-bitrate (non-master) playlist,
 *                     or a progressive file (single URL, no manifest).
 *  - `loading`      — still waiting on the manifest parse. Only HLS
 *                     entries can leave this state (ensureParsed is
 *                     HLS-scoped), so every other kind must map to a
 *                     terminal state here or the row sticks on
 *                     "Loading…" with a disabled button forever.
 */
export type QualityPickerState =
  | { kind: 'parse-error'; reason: string }
  | { kind: 'variants'; variants: HlsVariant[] }
  | { kind: 'no-supported' }
  | { kind: 'single' }
  | { kind: 'loading' };

export function qualityPickerState(entry: MediaEntry): QualityPickerState {
  if (entry.parseError) return { kind: 'parse-error', reason: entry.parseError };
  if (Array.isArray(entry.variants) && entry.variants.length > 0) {
    const variants = filterDownloadableVariants(entry.variants);
    return variants.length === 0 ? { kind: 'no-supported' } : { kind: 'variants', variants };
  }
  if (entry.isMaster === false) return { kind: 'single' };
  // Progressive = one direct media file; nothing to parse, always ready.
  if (entry.kind === 'progressive') return { kind: 'single' };
  // A resolved entry (variants array present) that still has no variant
  // to offer will never resolve further — 'loading' would stick forever.
  if (Array.isArray(entry.variants)) return { kind: 'no-supported' };
  return { kind: 'loading' };
}

/**
 * Is this entry still waiting on its HLS manifest parse — i.e. the
 * quality dropdown is showing "Loading…"? The popup's watchdog uses this
 * to decide whether to nudge the SW to (re-)parse; the SW can be torn
 * down mid-parse and leave the dropdown stuck otherwise. Scoped to HLS:
 * progressive entries render as 'single' without parsing, and DASH
 * entries without variants are hidden by filterTopLevel.
 */
export function isManifestLoading(entry: MediaEntry): boolean {
  return entry.kind === 'hls' && qualityPickerState(entry).kind === 'loading';
}

/**
 * Should the popup render the audio-track picker for this entry?
 * Two or more tracks → yes (the user has a meaningful choice).
 * One track or none → no (the default paired audio covers it).
 */
export function hasAudioTrackPicker(entry: MediaEntry): boolean {
  return Array.isArray(entry.audioTracks) && entry.audioTracks.length > 1;
}

/**
 * Pick the audio track to pre-select in the dropdown. Three rules:
 *
 *  1. A download is already running for this entry — pin to whichever
 *     track the SW resolved (carried on `DownloadState.audioTrackId`).
 *     Keeps the picker stable after the dropdown is hidden by the
 *     in-progress UI.
 *  2. One track is marked `isDefault` — use it. This is the
 *     load-bearing case for multi-dub videos: it's what fixes the
 *     "English video downloaded with French audio" regression.
 *  3. Fall back to the first track in the list (insertion order).
 */
export function pickDefaultAudioTrackId(
  entry: MediaEntry,
  downloadState: DownloadState | null | undefined,
): string | null {
  if (downloadState?.audioTrackId) return downloadState.audioTrackId;
  const tracks = entry.audioTracks;
  if (!tracks || tracks.length === 0) return null;
  const def = tracks.find((t) => t.isDefault);
  return (def ?? tracks[0]).id;
}

/**
 * Format an AudioTrack for the dropdown. Prefer `displayName`; mark
 * the default track so the user can recognize "original" at a glance
 * even when YouTube's localized displayName is opaque (e.g. just a
 * language code).
 */
export function formatAudioTrack(track: AudioTrack): string {
  return track.isDefault ? `${track.displayName} (original)` : track.displayName;
}
