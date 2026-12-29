// @vitest-environment jsdom
//
// Navigation targets relayed by bureau-api (bring_begin, bring_navigate,
// summon_incoming, ring accept, hunt jump) all reach crossAppNavigate. The
// SDK only ever navigates to a page of this suite on this origin; any other
// scheme or a protocol-relative form is dropped before it reaches either
// window.location.assign or the host router.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { crossAppNavigate, safeNavigateTarget } from './cross-app-navigate.js';

beforeEach(() => {
  window.history.pushState(null, '', '/b3/projects');
});

function navigatedTargets(rawUrl: string): string[] {
  const host = vi.fn();
  const assign = vi.fn();
  crossAppNavigate(host, rawUrl, assign);
  return [...assign.mock.calls, ...host.mock.calls].map((c) => String(c[0]));
}

describe('crossAppNavigate only navigates to pages of this suite', () => {
  for (const url of [
    "javascript:fetch('/b3/api/auth/me',{credentials:'include'})",
    'JaVaScRiPt:alert(1)',
    'javascript:fetch("https://elsewhere.example/?c="+document.cookie)',
    ' javascript:alert(1)',
    'data:text/html,<p>x</p>',
    'vbscript:msgbox(1)',
    '//elsewhere.example/b3/projects',
    '/\\elsewhere.example/b3/projects',
    'https://suite.example//elsewhere.example/x',
  ]) {
    it(`does not navigate to ${JSON.stringify(url.slice(0, 24))}`, () => {
      expect(navigatedTargets(url)).toEqual([]);
    });
  }

  it('still soft-navigates within the current app', () => {
    const host = vi.fn();
    const assign = vi.fn();
    crossAppNavigate(host, `${window.location.origin}/b3/projects/p1/board?view=list#t1`, assign);
    expect(host).toHaveBeenCalledWith('/b3/projects/p1/board?view=list#t1');
    expect(assign).not.toHaveBeenCalled();
  });

  it('still hard-loads another suite app', () => {
    const host = vi.fn();
    const assign = vi.fn();
    crossAppNavigate(host, '/banter/channels/general', assign);
    expect(assign).toHaveBeenCalledWith('/banter/channels/general');
    expect(host).not.toHaveBeenCalled();
  });

  it('treats an app segment followed by a query as that app', () => {
    const host = vi.fn();
    const assign = vi.fn();
    crossAppNavigate(host, '/b3?tab=1', assign);
    expect(host).toHaveBeenCalledWith('/b3?tab=1');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('safeNavigateTarget', () => {
  it('reduces absolute suite URLs to their path', () => {
    expect(safeNavigateTarget('https://suite.example/brief/documents/d1?x=1#h')).toBe(
      '/brief/documents/d1?x=1#h',
    );
  });

  it('keeps root-relative paths', () => {
    expect(safeNavigateTarget('/board/b1')).toBe('/board/b1');
  });

  it('refuses script schemes and non-strings', () => {
    expect(safeNavigateTarget('javascript:alert(1)')).toBeNull();
    expect(safeNavigateTarget(undefined)).toBeNull();
  });
});
