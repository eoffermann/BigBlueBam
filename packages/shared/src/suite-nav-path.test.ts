import { describe, expect, it } from 'vitest';
import { SUITE_NAV_PATH_MAX_LENGTH, toSuiteNavPath } from './suite-nav-path.js';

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

  it('keeps the root path and percent-encoded segments', () => {
    expect(toSuiteNavPath('/')).toBe('/');
    expect(toSuiteNavPath('https://suite.example')).toBe('/');
    expect(toSuiteNavPath('/beacon/a%2F%2Fb')).toBe('/beacon/a%2F%2Fb');
  });

  it('normalizes dot segments without leaving the origin', () => {
    expect(toSuiteNavPath('/b3/../banter/x')).toBe('/banter/x');
  });
});

describe('toSuiteNavPath: anything that is not a same-origin suite page is refused', () => {
  const refused: Array<[string, unknown]> = [
    ['javascript scheme', "javascript:fetch('/b3/api/v1/me')"],
    ['mixed-case javascript scheme', 'JaVaScRiPt:alert(1)'],
    ['javascript scheme with leading space', ' javascript:alert(1)'],
    ['javascript scheme with embedded tab', 'java\tscript:alert(1)'],
    ['data scheme', 'data:text/html,<p>x</p>'],
    ['vbscript scheme', 'vbscript:msgbox(1)'],
    ['blob scheme', 'blob:https://suite.example/uuid'],
    ['file scheme', 'file:///etc/hosts'],
    ['protocol-relative', '//elsewhere.example/b3'],
    ['backslash host', '/\\elsewhere.example/b3'],
    ['backslash anywhere', 'https://suite.example\\@elsewhere.example/'],
    ['path that becomes protocol-relative', 'https://suite.example//elsewhere.example/x'],
    ['bare relative path', 'b3/projects'],
    ['newline', '/b3/projects\n'],
    ['empty', ''],
    ['too long', `/${'a'.repeat(SUITE_NAV_PATH_MAX_LENGTH)}`],
    ['non-string', 42],
    ['null', null],
  ];
  for (const [name, input] of refused) {
    it(`refuses ${name}`, () => {
      expect(toSuiteNavPath(input)).toBeNull();
    });
  }
});
