// What an HLS media segment actually contains, judged from its bytes.
//
// The playlist is not a reliable witness: segment URLs carry arbitrary
// extensions (.ts, .m4s, .jpg, none), and a CDN that rejects the request
// can still answer 200 with an HTML or JSON error body. Sniffing the
// first segment lets the downloader pick the right assembly path and fail
// with a precise message instead of feeding non-TS bytes to mux.js.

export type SegmentContainer =
  | 'ts'
  /** ISO-BMFF starting with `ftyp` — an init segment or a self-initializing file. */
  | 'fmp4-init'
  /** ISO-BMFF media fragment (`styp` / `moof` / `sidx` / ...) that needs a separate init. */
  | 'fmp4-media'
  /** Printable text — an error page, JSON, or a playlist served in place of media. */
  | 'text'
  | 'unknown';

const TS_PACKET = 188;
const TS_SYNC = 0x47;
// Sites that disguise TS segments as images prepend a small fake header;
// the sync pattern still appears within the first couple of packets.
const TS_SCAN_LIMIT = 4 * TS_PACKET;

const FMP4_INIT_BOXES = new Set(['ftyp']);
const FMP4_MEDIA_BOXES = new Set(['styp', 'moof', 'sidx', 'emsg', 'prft', 'mdat', 'free', 'moov']);

function hasTsSync(bytes: Uint8Array): boolean {
  const limit = Math.min(TS_SCAN_LIMIT, bytes.length - 2 * TS_PACKET);
  for (let i = 0; i <= limit; i += 1) {
    if (
      bytes[i] === TS_SYNC &&
      bytes[i + TS_PACKET] === TS_SYNC &&
      bytes[i + 2 * TS_PACKET] === TS_SYNC
    ) {
      return true;
    }
  }
  return false;
}

function firstBoxType(bytes: Uint8Array): string | null {
  if (bytes.length < 8) return null;
  const size = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  // size 1 = 64-bit largesize follows; size 0 = box runs to end of file.
  if (size !== 0 && size !== 1 && size < 8) return null;
  return String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 256));
  if (sample.length === 0) return false;
  for (const b of sample) {
    const printable =
      b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b < 0x7f) || b >= 0x80;
    if (!printable) return false;
  }
  // Bytes ≥ 0x80 are allowed above so UTF-8 error pages qualify, but a
  // sample made mostly of them is binary, not prose.
  let ascii = 0;
  for (const b of sample) if (b < 0x80) ascii += 1;
  return ascii / sample.length > 0.9;
}

export function sniffSegment(bytes: Uint8Array): SegmentContainer {
  const box = firstBoxType(bytes);
  if (box && FMP4_INIT_BOXES.has(box)) return 'fmp4-init';
  if (box && FMP4_MEDIA_BOXES.has(box)) return 'fmp4-media';
  if (hasTsSync(bytes)) return 'ts';
  if (looksLikeText(bytes)) return 'text';
  return 'unknown';
}

/** Short printable excerpt of a text body, for error messages. */
export function textExcerpt(bytes: Uint8Array, max = 120): string {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, max * 2));
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}
