import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { USER_CONTENT_CSP } from './file-serving.js';

// nginx adds a fallback CSP on /files/ when the api sent none (errors, 401s).
// It states the same rule as the api, so it must be the same string as
// USER_CONTENT_CSP in every nginx profile.

const PROFILES = ['nginx.conf', 'nginx-with-site.conf', 'nginx.railway.conf'];

function fallbackCsp(conf: string): string | null {
  const block = /map \$upstream_http_content_security_policy \$bbb_files_csp \{([\s\S]*?)\}/.exec(conf);
  if (!block) return null;
  const line = /""\s+"([^"]*)";/.exec(block[1]!);
  return line ? line[1]! : null;
}

describe('nginx /files/ fallback CSP', () => {
  for (const profile of PROFILES) {
    it(`${profile} uses USER_CONTENT_CSP`, () => {
      const path = fileURLToPath(new URL(`../../../infra/nginx/${profile}`, import.meta.url));
      expect(fallbackCsp(readFileSync(path, 'utf8'))).toBe(USER_CONTENT_CSP);
    });
  }
});
