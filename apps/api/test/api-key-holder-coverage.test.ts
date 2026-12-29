import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every service that logs in with a bbam_ API key must pass the key's user
// through apiKeyHolder (@bigbluebam/shared), so a key minted for a member by
// someone else never carries SuperUser powers in any product api.

const APPS = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

function authPluginsThatReadApiKeys(): string[] {
  const out: string[] = [];
  for (const app of readdirSync(APPS)) {
    const file = join(APPS, app, 'src', 'plugins', 'auth.ts');
    if (!existsSync(file)) continue;
    const src = readFileSync(file, 'utf8');
    // apps/api looks keys up through lib/api-key-lookup.ts (findApiKeyForToken).
    if (src.includes('.from(apiKeys)') || src.includes('findApiKeyForToken(')) {
      out.push(`${app}/src/plugins/auth.ts`);
    }
  }
  return out;
}

describe('API key logins go through apiKeyHolder in every service', () => {
  const plugins = authPluginsThatReadApiKeys();

  it('finds the product api auth plugins', () => {
    expect(plugins.length).toBeGreaterThanOrEqual(18);
  });

  it.each(plugins)('%s calls apiKeyHolder on the key user', (rel) => {
    const src = readFileSync(join(APPS, rel), 'utf8');
    expect(src).toMatch(/buildAuthUser\(\s*apiKeyHolder\(candidate\.user, candidate\.apiKey\)/);
    expect(src).not.toMatch(/buildAuthUser\(\s*candidate\.user\s*,/);
  });
});
