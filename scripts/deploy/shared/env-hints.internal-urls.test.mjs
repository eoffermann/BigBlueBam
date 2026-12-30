// Every service-to-service URL the Railway catalog declares must have a
// computed hint pointing at Railway internal DNS. An optional *_INTERNAL_URL
// without a hint is silently left unset, and the service then falls back to
// its docker-compose default (http://<name>:<port>), which does not resolve
// on Railway. Bureau's surface-huddle gate fails closed on an unreachable
// peer, so a missing BRIEF/BOARD/BOOK value would refuse every huddle there.
import { describe, it, expect } from 'vitest';
import { APP_SERVICES, JOB_SERVICES } from './services.mjs';
import { hintFor } from './env-hints.mjs';

const INTERNAL_URL = /_INTERNAL_URL$/;

function declaredInternalUrls() {
  const out = new Map();
  for (const svc of [...APP_SERVICES, ...JOB_SERVICES]) {
    for (const name of [...(svc.env?.required ?? []), ...(svc.env?.optional ?? [])]) {
      if (!INTERNAL_URL.test(name)) continue;
      if (!out.has(name)) out.set(name, []);
      out.get(name).push(svc.name);
    }
  }
  return out;
}

describe('internal service URLs on Railway', () => {
  it('every *_INTERNAL_URL in the catalog has a computed railway.internal hint', () => {
    const missing = [];
    for (const [name, services] of declaredInternalUrls()) {
      const hint = hintFor(name);
      if (hint.kind !== 'computed' || !String(hint.value).includes('.railway.internal:')) {
        missing.push(`${name} (declared by ${services.join(', ')})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('bureau-api gets its peer URLs for huddle checks and leave-a-note', () => {
    const bureau = APP_SERVICES.find((s) => s.name === 'bureau-api');
    const declared = [...bureau.env.required, ...bureau.env.optional];
    for (const name of ['BRIEF_INTERNAL_URL', 'BOARD_INTERNAL_URL', 'BOOK_INTERNAL_URL', 'BANTER_INTERNAL_URL']) {
      expect(declared).toContain(name);
    }
    expect(hintFor('BRIEF_INTERNAL_URL').value).toBe('http://brief-api.railway.internal:8080');
    expect(hintFor('BOARD_INTERNAL_URL').value).toBe('http://board-api.railway.internal:8080');
    expect(hintFor('BOOK_INTERNAL_URL').value).toBe('http://book-api.railway.internal:8080');
    expect(hintFor('BANTER_INTERNAL_URL').value).toBe('http://banter-api.railway.internal:8080');
  });
});
