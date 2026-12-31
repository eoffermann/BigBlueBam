import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every service that logs in with a bbam_ API key must honor the agent kill
// switch: the candidate lookup reads agent_policies.enabled and a disabled
// agent's key is refused with agentDisabledBody (@bigbluebam/shared).

const APPS = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

function authPluginsThatReadApiKeys(): string[] {
  const out: string[] = [];
  for (const app of readdirSync(APPS)) {
    const file = join(APPS, app, 'src', 'plugins', 'auth.ts');
    if (!existsSync(file)) continue;
    if (readFileSync(file, 'utf8').includes('.from(apiKeys)')) out.push(`${app}/src/plugins/auth.ts`);
  }
  return out;
}

describe('API key logins honor the agent kill switch in every service', () => {
  const plugins = authPluginsThatReadApiKeys();

  it('finds the product api auth plugins', () => {
    // The 17 product apis query api_keys in their auth plugin; the Bam api
    // does it in lib/api-key-lookup.ts (checked below).
    expect(plugins.length).toBeGreaterThanOrEqual(17);
  });

  it('the Bam api key lookup reads agent_policies and its auth plugin refuses a disabled agent', () => {
    const lookup = readFileSync(join(APPS, 'api/src/lib/api-key-lookup.ts'), 'utf8');
    expect(lookup).toMatch(/agent_disabled: sql<boolean>`exists \(select 1 from \$\{agentPolicies\}/);
    const plugin = readFileSync(join(APPS, 'api/src/plugins/auth.ts'), 'utf8');
    expect(plugin).toMatch(/candidate\.agent_disabled/);
    expect(plugin).toMatch(/agentDisabledBody\(request\.id\)/);
  });

  it.each(plugins)('%s reads agent_policies and refuses a disabled agent', (rel) => {
    const src = readFileSync(join(APPS, rel), 'utf8');
    expect(src).toMatch(/agent_disabled: sql<boolean>`exists \(select 1 from (\$\{agentPolicies\}|agent_policies)/);
    expect(src).toMatch(/candidate\.agent_disabled/);
    expect(src).toMatch(/agentDisabledBody\(request\.id\)/);
  });

  it('the helpdesk agent-key path and the iCal feed honor it too', () => {
    for (const rel of ['helpdesk-api/src/lib/agent-auth.ts', 'api/src/routes/ical.routes.ts']) {
      const src = readFileSync(join(APPS, rel), 'utf8');
      expect(src, rel).toMatch(/agent_disabled/);
    }
    // The agent routes verify keys only through the shared verifyAgentApiKey
    // (lib/agent-auth.ts above), so they get the kill switch from there and
    // keep no key lookup of their own.
    const agentRoutes = readFileSync(join(APPS, 'helpdesk-api/src/routes/agent.routes.ts'), 'utf8');
    expect(agentRoutes).toMatch(/verifyAgentApiKey\(/);
    expect(agentRoutes).not.toMatch(/helpdeskAgentApiKeys\.key_hash/);
  });
});
