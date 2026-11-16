import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { sniffSegment, textExcerpt } from './hls-container.js';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(
    readFileSync(new URL(`../../node_modules/mux.js/test/segments/${name}`, import.meta.url)),
  );

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('sniffSegment', () => {
  it('recognizes MPEG-TS', () => {
    expect(sniffSegment(fixture('test-segment.ts'))).toBe('ts');
  });

  it('recognizes MPEG-TS behind a fake image header', () => {
    const ts = fixture('test-segment.ts');
    const disguised = new Uint8Array(ts.length + 70);
    disguised.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    disguised.set(ts, 70);
    expect(sniffSegment(disguised)).toBe('ts');
  });

  it('tells fMP4 init sections from media fragments', () => {
    expect(sniffSegment(fixture('dash-608-captions-init.mp4'))).toBe('fmp4-init');
    expect(sniffSegment(fixture('dash-608-captions-seg.m4s'))).toBe('fmp4-media');
  });

  it('flags error bodies served in place of media', () => {
    expect(sniffSegment(text('<html><body>403 Forbidden</body></html>'))).toBe('text');
    expect(sniffSegment(text('{"error":"hotlink denied"}'))).toBe('text');
    expect(sniffSegment(text('#EXTM3U\n#EXT-X-VERSION:3\n'))).toBe('text');
  });

  it('leaves other binary data unclassified', () => {
    expect(sniffSegment(fixture('test-aac-segment.aac'))).toBe('unknown');
    expect(sniffSegment(new Uint8Array(0))).toBe('unknown');
  });
});

describe('textExcerpt', () => {
  it('collapses whitespace and caps the length', () => {
    expect(textExcerpt(text('<html>\n  <body>denied</body>\n</html>'))).toBe(
      '<html> <body>denied</body> </html>',
    );
    expect(textExcerpt(text('x'.repeat(500)), 20)).toHaveLength(20);
  });
});
