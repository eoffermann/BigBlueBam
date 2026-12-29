import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SUITE_NAV_PATH_MAX_LENGTH,
  SUITE_PAGE_MOUNTS,
  toSuiteNavPath,
} from './suite-nav-path.js';

describe('toSuiteNavPath: suite pages are accepted', () => {
  it('keeps a root-relative path with query and fragment', () => {
    expect(toSuiteNavPath('/b3/projects/abc?tab=board#top')).toBe(
      '/b3/projects/abc?tab=board#top',
    );
  });

  it('reduces an absolute http(s) URL to its path', () => {
    expect(toSuiteNavPath('https://suite.example/banter/channels/general')).toBe(
      '/banter/channels/general',
    );
    expect(toSuiteNavPath('http://localhost/b3/tasks/1?x=1#y')).toBe('/b3/tasks/1?x=1#y');
    expect(toSuiteNavPath('HTTPS://suite.example/brief/documents/d1')).toBe(
      '/brief/documents/d1',
    );
  });

  it('keeps percent-encoded segments', () => {
    expect(toSuiteNavPath('/beacon/a%20b')).toBe('/beacon/a%20b');
  });

  it('normalizes dot segments without leaving the origin', () => {
    expect(toSuiteNavPath('/b3/../banter/x')).toBe('/banter/x');
  });
});

describe('toSuiteNavPath accepts every location.href a suite page can report', () => {
  it('keeps a page whose query holds a backslash', () => {
    const href = new URL('https://suite.example/beacon/search?q=C:\\temp').href;
    expect(href.includes('\\')).toBe(true);
    expect(toSuiteNavPath(href)).toBe('/beacon/search?q=C:\\temp');
  });

  it('keeps a page whose fragment holds a backslash', () => {
    const href = new URL('https://suite.example/brief/documents/d1#a\\b').href;
    expect(href.includes('\\')).toBe(true);
    expect(toSuiteNavPath(href)).toBe('/brief/documents/d1#a\\b');
  });

  it('keeps a page whose filter query runs past 2048 characters', () => {
    const href = `https://suite.example/bench/explore?filter=${'x'.repeat(4000)}`;
    expect(toSuiteNavPath(href)).toBe(`/bench/explore?filter=${'x'.repeat(4000)}`);
  });

  it('never yields a protocol-relative path from dot-segment forms', () => {
    for (const raw of [
      '/.//elsewhere.example/x',
      '/a/..//elsewhere.example/x',
      '/%2e//elsewhere.example',
      '/%2e%2e//elsewhere.example',
      'https://a.example/.//elsewhere.example',
      'https://a.example/x/..//elsewhere.example',
    ]) {
      const out = toSuiteNavPath(raw);
      if (out !== null) {
        expect(new URL(out, 'https://suite.example').origin).toBe('https://suite.example');
      }
    }
  });
});

describe('toSuiteNavPath: anything that is not a same-origin suite page is refused', () => {
  const refused: Array<[string, unknown]> = [
    ['javascript scheme', 'javascript:void(0)'],
    ['mixed-case javascript scheme', 'JaVaScRiPt:void(0)'],
    ['javascript scheme with leading space', ' javascript:void(0)'],
    ['javascript scheme with embedded tab', 'java\tscript:void(0)'],
    ['data scheme', 'data:text/plain,x'],
    ['vbscript scheme', 'vbscript:void(0)'],
    ['blob scheme', 'blob:https://suite.example/uuid'],
    ['file scheme', 'file:///etc/hosts'],
    ['protocol-relative', '//elsewhere.example/b3'],
    ['backslash host', '/\\elsewhere.example/b3'],
    ['backslash before the query', 'https://suite.example\\@elsewhere.example/'],
    ['backslash in the path', '/b3\\projects?q=1'],
    ['path that becomes protocol-relative', 'https://suite.example//elsewhere.example/x'],
    ['bare relative path', 'b3/projects'],
    ['newline in the path', '/b3/projects\n'],
    ['space in the path', '/b3/pro jects?q=1'],
    ['empty', ''],
    ['too long', `/b3/${'a'.repeat(SUITE_NAV_PATH_MAX_LENGTH)}`],
    ['non-string', 42],
    ['null', null],
  ];
  for (const [name, input] of refused) {
    it(`refuses ${name}`, () => {
      expect(toSuiteNavPath(input)).toBeNull();
    });
  }
});

describe('toSuiteNavPath only accepts pages of the suite SPAs', () => {
  it('accepts every SPA mount, with or without a trailing path', () => {
    for (const mount of SUITE_PAGE_MOUNTS) {
      expect(toSuiteNavPath(`/${mount}`)).toBe(`/${mount}`);
      expect(toSuiteNavPath(`https://suite.example/${mount}/x?y=1`)).toBe(`/${mount}/x?y=1`);
    }
  });

  const notPages: Array<[string, string]> = [
    ['the site root', '/'],
    ['an origin with no path', 'https://suite.example'],
    ['email click tracking', '/t/c/abc'],
    ['unsubscribe', 'https://suite.example/unsub/abc'],
    ['uploaded files', '/files/org/a.html'],
    ['default avatars', '/avatars/a.png'],
    ['public form endpoints', '/forms/f1'],
    ['the MCP server', '/mcp/'],
    ['the LiveKit signal socket', '/livekit-ws/rtc'],
    ['an app API', '/b3/api/v1/tasks'],
    ['another app API', 'https://suite.example/helpdesk/api/tickets'],
    ['an app socket', '/banter/ws'],
    ['log ingest', '/blip/ingest/v1'],
    ['an unknown first segment', '/b4/projects'],
    ['a mount in another case', '/B3/projects'],
    ['a percent-encoded mount', '/%62%33/projects'],
    ['an encoded slash in the mount', '/b3%2Fapi/v1'],
    ['an encoded slash after the mount', '/b3/api%2Fv1'],
    ['an encoded climb out of a page', '/b3/projects/%2e%2e%2f%2e%2e%2ffiles/a'],
    ['an encoded API subpath', '/b3/%61pi/v1'],
    ['a repeated slash before the API', '/b3//api/v1'],
    ['a malformed escape', '/b3/%zz'],
  ];
  for (const [name, input] of notPages) {
    it(`refuses ${name}`, () => {
      expect(toSuiteNavPath(input)).toBeNull();
    });
  }
});

describe('SUITE_PAGE_MOUNTS matches the SPA locations nginx serves', () => {
  for (const conf of ['nginx.conf', 'nginx.railway.conf', 'nginx-with-site.conf']) {
    it(`agrees with infra/nginx/${conf}`, () => {
      const text = readFileSync(
        fileURLToPath(new URL(`../../../infra/nginx/${conf}`, import.meta.url)),
        'utf8',
      );
      const spaMounts = new Set<string>();
      for (const m of text.matchAll(/try_files\s[^;]*\s\/([a-z0-9-]+)\/index\.html\s*;/g)) {
        spaMounts.add(m[1] as string);
      }
      expect([...spaMounts].sort()).toEqual([...SUITE_PAGE_MOUNTS].sort());
    });
  }
});
