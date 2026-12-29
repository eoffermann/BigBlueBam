import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The iOS apps' universal links come from one file,
// infra/nginx/well-known/apple-app-site-association, served by every nginx
// profile. This checks the file against the deep-link formats the suite
// actually produces (and the pages that must stay in Safari), and that every
// nginx config serves it and the frontend image ships it.

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(join(repo, p), 'utf8').replace(/\r\n/g, '\n');

interface Component {
  '/': string;
  '?'?: Record<string, string>;
  exclude?: boolean;
}
interface Aasa {
  applinks: { details: { appIDs: string[]; components: Component[] }[] };
  webcredentials: { apps: string[] };
}

const aasa = JSON.parse(read('infra/nginx/well-known/apple-app-site-association')) as Aasa;
const TEAM = 'A5T3Y4546X';
const BANTER = `${TEAM}.com.bigblueceiling.bbam.banter`;
const BAM = `${TEAM}.com.bigblueceiling.bbam.bam`;

// Apple's AASA pattern rules: `*` matches any run of characters (including
// none), `?` exactly one; everything else is literal.
function glob(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

/** The app that opens this URL, or null if it stays in Safari. */
function appFor(url: string): string | null {
  const u = new URL(url, 'https://bigbluebam.com');
  for (const detail of aasa.applinks.details) {
    for (const c of detail.components) {
      if (!glob(c['/']).test(u.pathname)) continue;
      const q = c['?'];
      if (q && !Object.entries(q).every(([k, v]) => glob(v).test(u.searchParams.get(k) ?? ''))) continue;
      return c.exclude ? null : (detail.appIDs[0] ?? null);
    }
  }
  return null;
}

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';

describe('apple-app-site-association', () => {
  it('opens Banter for the links Banter produces', () => {
    for (const url of [
      '/banter',
      '/banter/',
      '/banter/channels/general',
      `/banter/channels/general?message=${ID}`,
      `/banter/channels/general?thread=${ID}&message=${ID}`,
      `/banter/dm/${ID}?message=${ID}`,
      `/banter/go/${ID}`,
    ]) {
      expect({ url, app: appFor(url) }).toEqual({ url, app: BANTER });
    }
  });

  it('opens Bam for task links', () => {
    for (const url of [`/b3/projects/${ID}/board?task=${ID}`, '/b3/tasks/ref/BAM-123', `/b3/tasks/${ID}`]) {
      expect({ url, app: appFor(url) }).toEqual({ url, app: BAM });
    }
  });

  it('leaves everything else in Safari', () => {
    for (const url of [
      '/banter/settings',
      '/banter/browse',
      '/banter/search?q=x',
      '/banter/api/v1/channels',
      '/banter/ws',
      '/b3/',
      '/b3/settings',
      `/b3/projects/${ID}/board`,
      '/b3/api/auth/me',
      '/b3/superuser',
      '/helpdesk/',
    ]) {
      expect({ url, app: appFor(url) }).toEqual({ url, app: null });
    }
  });

  it('lists both apps for password autofill', () => {
    expect(aasa.webcredentials.apps.sort()).toEqual([BAM, BANTER].sort());
  });

  it.each(['infra/nginx/nginx.conf', 'infra/nginx/nginx.railway.conf', 'infra/nginx/nginx-with-site.conf'])(
    '%s serves it as JSON at the exact path',
    (conf) => {
      const src = read(conf);
      expect(src).toMatch(
        /location = \/\.well-known\/apple-app-site-association \{\s*default_type application\/json;\s*alias \/usr\/share\/nginx\/well-known\/apple-app-site-association;\s*\}/,
      );
    },
  );

  it('the frontend image ships the file where nginx serves it from', () => {
    expect(read('apps/frontend/Dockerfile')).toContain(
      'COPY infra/nginx/well-known/ /usr/share/nginx/well-known/',
    );
  });
});
