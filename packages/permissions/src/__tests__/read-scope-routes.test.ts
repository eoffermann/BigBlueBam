import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolve } from '../resolver.js';
import type { PermissionContext } from '../types.js';

// A route marked readScopeAllowed changes nothing, and the auth plugins let
// 'read' API keys call it. The resolver's API-key ceiling must agree: the id
// the route's requireCan gate names has to resolve to allow for a 'read'
// key whose role holds it, or the key passes the auth plugin and is then
// refused with api_key_ceiling_exceeded (for example Beacon search, which
// the MCP beacon_search tool calls, and Blast template preview).

const APPS = resolvePath(process.cwd(), '../../apps');
const ROUTE_START = /fastify\.(get|post|put|patch|delete)\s*[<(]/;

function readScopeGateIds(): Map<string, string> {
  const out = new Map<string, string>();
  for (const app of readdirSync(APPS)) {
    const dir = join(APPS, app, 'src/routes');
    if (!existsSync(dir)) continue;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const entry of readdirSync(cur)) {
        const path = join(cur, entry);
        if (statSync(path).isDirectory()) {
          stack.push(path);
          continue;
        }
        if (!entry.endsWith('.ts')) continue;
        const lines = readFileSync(path, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!ROUTE_START.test(lines[i]!)) continue;
          let end = i + 1;
          while (end < lines.length && end < i + 40 && !ROUTE_START.test(lines[end]!)) end++;
          const own = lines.slice(i, end).join('\n');
          if (!/readScopeAllowed:\s*true/.test(own)) continue;
          for (const m of own.matchAll(/requireCan\(\s*['"]([a-z0-9_.]+)['"]/g)) {
            out.set(m[1]!, `${app}/${entry}:${i + 1}`);
          }
        }
      }
    }
  }
  return out;
}

const GROUP = 'g-member';
const ORG = 'o1';

function readKeyCtx(permissionId: string): PermissionContext {
  return {
    subject: { id: 'u1', is_superuser: false, kind: 'human', api_key_scope: 'read' },
    memberships: [{ group_id: GROUP, scope_type: 'org', scope_id: ORG, detached_at: null }],
    account_overrides: [],
    group_defaults: new Map([[`${GROUP}:${permissionId}`, true]]),
  };
}

describe('read-scope routes and the API-key ceiling', () => {
  const gates = readScopeGateIds();

  it('finds the read-scope routes (Beacon search and context, Blast preview and evaluate)', () => {
    for (const id of [
      'beacon.search.create',
      'beacon.search_context.create',
      'blast.template_preview.create',
      'blast.segment_evaluate.create',
    ]) {
      expect(gates.has(id), id).toBe(true);
    }
  });

  it("a 'read' API key is allowed every id that gates a read-scope route, when its role holds it", () => {
    const refused: string[] = [];
    for (const [id, where] of gates) {
      const r = resolve(readKeyCtx(id), id, { org_id: ORG });
      if (r.decision !== 'allow') refused.push(`${id} (${where}): ${r.reason}`);
    }
    expect(refused).toEqual([]);
  });

  it("a 'read' API key is still refused a write id", () => {
    const r = resolve(readKeyCtx('beacon.search_saved.create'), 'beacon.search_saved.create', { org_id: ORG });
    expect(r).toMatchObject({ decision: 'deny', reason: 'api_key_ceiling_exceeded' });
  });
});
