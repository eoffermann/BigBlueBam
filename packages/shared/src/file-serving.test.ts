import { describe, it, expect } from 'vitest';
import {
  splitObjectKey,
  mimeEssence,
  isScriptCapableMime,
  isInlineSafeMime,
  normalizeUploadMime,
  contentDisposition,
  userContentHeaders,
  USER_CONTENT_CSP,
  USER_CONTENT_PDF_CSP,
} from './file-serving.js';

describe('splitObjectKey', () => {
  it('splits a plain relative key into segments', () => {
    expect(splitObjectKey('uploads/org/1-a.png')).toEqual(['uploads', 'org', '1-a.png']);
  });

  it('refuses keys that are not plain relative paths', () => {
    for (const k of [
      '',
      '/uploads/a.png',
      'uploads//a.png',
      'uploads/a.png/',
      'uploads/./a.png',
      'uploads/../a.png',
      'uploads\\a.png',
      'uploads/a\u0000.png',
      'uploads/a\n.png',
      'uploads/a\u007f.png',
      'x'.repeat(1025),
      42,
      null,
    ]) {
      expect(splitObjectKey(k)).toBeNull();
    }
  });
});

describe('mimeEssence', () => {
  it('lower-cases and strips parameters and surrounding spaces', () => {
    expect(mimeEssence('Image/PNG')).toBe('image/png');
    expect(mimeEssence(' text/plain; charset=utf-8 ')).toBe('text/plain');
  });

  it('refuses values that are not one well-formed media type', () => {
    for (const v of ['', 'png', '"image/png"', 'image/png, image/png', 'image/ png', 'a\\b/c', null, undefined]) {
      expect(mimeEssence(v as string)).toBeNull();
    }
  });
});

describe('isScriptCapableMime', () => {
  it('flags document and script types, including any +xml type', () => {
    for (const t of [
      'text/html',
      'TEXT/HTML; charset=utf-8',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/xml',
      'application/xml',
      'application/rss+xml',
      'application/javascript',
    ]) {
      expect(isScriptCapableMime(t)).toBe(true);
    }
  });

  it('treats an unparseable value as unsafe', () => {
    expect(isScriptCapableMime('image/png, image/png')).toBe(true);
  });

  it('does not flag images, PDF, media or plain data', () => {
    for (const t of ['image/png', 'application/pdf', 'video/mp4', 'text/plain', 'text/csv', 'application/json']) {
      expect(isScriptCapableMime(t)).toBe(false);
    }
  });
});

describe('normalizeUploadMime', () => {
  it('returns the essence for an acceptable type', () => {
    expect(normalizeUploadMime('image/JPEG')).toBe('image/jpeg');
  });

  it('returns null for document types and malformed values', () => {
    expect(normalizeUploadMime('image/svg+xml')).toBeNull();
    expect(normalizeUploadMime('image/png, image/png')).toBeNull();
    expect(normalizeUploadMime('text/html;charset=utf-8')).toBeNull();
  });
});

describe('contentDisposition', () => {
  it('quotes a plain ASCII name', () => {
    expect(contentDisposition('inline', 'photo.png')).toBe('inline; filename="photo.png"');
  });

  it('drops quotes and line breaks and adds a UTF-8 name for non-ASCII', () => {
    const v = contentDisposition('attachment', 'r\u00e9sum\u00e9 "x".pdf');
    expect(v.startsWith('attachment; filename="r_sum_ x.pdf"')).toBe(true);
    expect(v).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%22x%22.pdf");
    expect(contentDisposition('attachment', 'a\r\nb.txt')).toBe('attachment; filename="ab.txt"');
  });

  it('omits the name when none is given', () => {
    expect(contentDisposition('attachment')).toBe('attachment');
  });
});

describe('userContentHeaders', () => {
  it('shows raster images inline in a sandbox', () => {
    const h = userContentHeaders({ contentType: 'image/png', filename: 'a.png' });
    expect(h['Content-Type']).toBe('image/png');
    expect(h['Content-Disposition']).toBe('inline; filename="a.png"');
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Content-Security-Policy']).toBe(USER_CONTENT_CSP);
    expect(isInlineSafeMime('image/png')).toBe(true);
  });

  it('shows PDF inline without script', () => {
    const h = userContentHeaders({ contentType: 'application/pdf' });
    expect(h['Content-Disposition']).toBe('inline');
    expect(h['Content-Security-Policy']).toBe(USER_CONTENT_PDF_CSP);
  });

  it('downloads HTML as an opaque binary', () => {
    const h = userContentHeaders({ contentType: 'text/html', filename: 'x.html' });
    expect(h['Content-Type']).toBe('application/octet-stream');
    expect(h['Content-Disposition']).toBe('attachment; filename="x.html"');
    expect(h['Content-Security-Policy']).toContain('sandbox');
  });

  it('downloads SVG but keeps its type so image tags still render it', () => {
    const h = userContentHeaders({ contentType: 'image/svg+xml' });
    expect(h['Content-Type']).toBe('image/svg+xml');
    expect(h['Content-Disposition']).toBe('attachment');
    expect(h['Content-Security-Policy']).toContain('sandbox');
  });

  it('downloads other types under their own type', () => {
    const h = userContentHeaders({ contentType: 'text/csv; charset=utf-8' });
    expect(h['Content-Type']).toBe('text/csv');
    expect(h['Content-Disposition']).toBe('attachment');
  });

  it('downloads a malformed type as an opaque binary', () => {
    const h = userContentHeaders({ contentType: 'image/png, image/png' });
    expect(h['Content-Type']).toBe('application/octet-stream');
    expect(h['Content-Disposition']).toBe('attachment');
  });

  it('honours forceDownload for inline-safe types', () => {
    const h = userContentHeaders({ contentType: 'application/pdf', forceDownload: true });
    expect(h['Content-Disposition']).toBe('attachment');
    expect(h['Content-Security-Policy']).toBe(USER_CONTENT_CSP);
  });
});
