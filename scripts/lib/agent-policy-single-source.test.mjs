// #461: the §15 agent kill switch is decided in one place, agentPolicyDecision in
// packages/shared/src/agent-policy.ts. Before #461 a missing agent_policies row failed closed in
// the MCP PolicyGate but meant "no gate" in the Banter pattern fan-out and both agent webhook
// dispatchers, because each surface carried its own `if (policy) { if (!policy.enabled) ... }`.
//
// This guard fails when server code grows a second implementation:
//   1. a definition of the decision or the allowlist matcher (agentPolicyDecision,
//      isAgentPolicyGated, matchesAllowlist, isToolAllowed, matchesGlob) outside the shared module;
//   2. in a file that touches agent policies, a direct test of a policy's enabled flag
//      (`!policy.enabled`, `policy.enabled === false`, `if (policy.enabled)`,
//      `agent_policy_enabled === false`) or a hand-rolled allowlist glob (`endsWith('.*')`);
//   3. a known gate site that stops importing the shared decision;
//   4. (#475) a second READ of the gate row: `agent_policy_gate_row(` anywhere outside the shared
//      reader (packages/shared/src/agent-policy-gate-read.ts), or, in a file that gates (a known
//      gate site, or any file calling agentPolicyDecision), an org-bound read of agent_policies
//      (`.from(agentPolicies)` or SQL `FROM / JOIN agent_policies`) outside the admin readers
//      allowlisted below. An org-bound read sees no row while the agent acts outside its home org,
//      so two surfaces reading two ways disagree about the same agent.
//
// Server code only: apps/api, apps/*-api, apps/worker, apps/mcp-server and packages/*. A SPA that
// shows whether an agent is switched off is displaying the flag, not gating on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './strip-comments.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = 'packages/shared/src/agent-policy.ts';

// Every surface that gates an agent on its policy row. Each must call the shared decision.
const GATE_SITES = [
  'apps/api/src/services/agent-policy.service.ts',
  'apps/api/src/services/agent-webhook.service.ts',
  'apps/banter-api/src/services/agent-subscriptions.service.ts',
  'apps/bolt-api/src/services/webhook-dispatch-hook.ts',
  'apps/mcp-server/src/lib/register-tool.ts',
  'apps/worker/src/jobs/banter-pattern-match.job.ts',
  'packages/permissions/src/resolver.ts',
];

const DEFINITION = /(?:\bfunction\s+|\b(?:const|let|var)\s+)(agentPolicyDecision|isAgentPolicyGated|matchesAllowlist|isToolAllowed|matchesGlob)\b/g;
const TOUCHES_POLICY = /agent_polic|agentPolic|agent_policy|allowed_tools/i;
const SECOND_DECISION = [
  { re: /!\s*\w*polic\w*\s*\??\.\s*enabled\b/gi, what: 'tests a policy enabled flag directly' },
  { re: /\b\w*polic\w*\s*\??\.\s*enabled\s*(?:===|!==|==|!=)\s*(?:true|false)\b/gi, what: 'tests a policy enabled flag directly' },
  { re: /\bif\s*\(\s*\w*polic\w*\s*\??\.\s*enabled\s*\)/gi, what: 'tests a policy enabled flag directly' },
  { re: /\bagent_policy_enabled\s*(?:===|!==|==|!=)\s*(?:true|false)\b/g, what: 'tests agent_policy_enabled directly' },
  { re: /\.endsWith\(\s*['"][._]?\*['"]\s*\)/g, what: 'hand-rolls an allowlist glob' },
];

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

// #475: the one gate read of the policy row.
const READER = 'packages/shared/src/agent-policy-gate-read.ts';
const GATE_FN_CALL = /\bagent_policy_gate_row\s*\(/g;
const ORG_BOUND_READ = [/\.from\(\s*agentPolicies\s*\)/g, /\b(?:FROM|JOIN)\s+"?agent_policies"?\b/gi];
/**
 * Org-bound reads of agent_policies that are not gate reads, in files that also gate. Keyed by
 * `<file>#<enclosing function>`. Shrink only.
 */
const ADMIN_READERS = new Map([
  ['apps/api/src/services/agent-policy.service.ts#getPolicy', 'admin view/edit of the row, org-bound on purpose (an org sees only rows it owns)'],
  ['apps/api/src/services/agent-policy.service.ts#listPolicies', 'admin list of the org-owned rows, org-bound on purpose'],
]);

/** The name of the last function declared before `idx`, or null. */
function enclosingFunction(src, idx) {
  let name = null;
  for (const m of src.slice(0, idx).matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) name = m[1];
  return name;
}

/** Second reads of the gate row in one file (#475). */
export function readOffenders(file, raw, { gateSite = GATE_SITES.includes(file) } = {}) {
  if (file === READER) return [];
  const src = stripComments(raw);
  const out = [];
  for (const m of src.matchAll(GATE_FN_CALL)) {
    out.push(`${file}:${lineOf(src, m.index)}: calls agent_policy_gate_row itself; use readAgentPolicyGateRow / agentPolicyGateEnabledSql from @bigbluebam/shared`);
  }
  if (gateSite || /\bagentPolicyDecision\s*\(/.test(src)) {
    for (const re of ORG_BOUND_READ) {
      for (const m of src.matchAll(re)) {
        const fn = enclosingFunction(src, m.index);
        if (fn && ADMIN_READERS.has(`${file}#${fn}`)) continue;
        out.push(`${file}:${lineOf(src, m.index)}: reads agent_policies org-bound (\`${m[0]}\`) in a file that gates; read the gate row with readAgentPolicyGateRow from @bigbluebam/shared`);
      }
    }
  }
  return out;
}

/** Second implementations in one file. */
export function offenders(file, raw) {
  if (file === HOME) return [];
  const src = stripComments(raw);
  const out = [...readOffenders(file, raw)];
  for (const m of src.matchAll(DEFINITION)) {
    out.push(`${file}:${lineOf(src, m.index)}: defines ${m[1]}; import it from @bigbluebam/shared`);
  }
  if (TOUCHES_POLICY.test(src)) {
    for (const { re, what } of SECOND_DECISION) {
      for (const m of src.matchAll(re)) {
        out.push(`${file}:${lineOf(src, m.index)}: ${what} (\`${m[0].trim()}\`); decide with agentPolicyDecision`);
      }
    }
  }
  return out;
}

const SERVER_FILE = /^(?:apps\/(?:api|[a-z]+-api|worker|mcp-server)|packages\/[a-z-]+)\/src\//;

/**
 * Server source files that could hold a second implementation. `git grep` does the prefilter
 * (reading every source file from node is slow on a cold Windows disk); the rules then run on
 * the stripped text.
 */
function candidateFiles() {
  const out = execFileSync(
    'git',
    [
      'grep', '--untracked', '-l', '-i', '-E',
      'agent_polic|agentPolic|allowed_tools|matchesGlob|matchesAllowlist|isToolAllowed|agentPolicyDecision|isAgentPolicyGated',
      '--', 'apps/*/src/*.ts', 'packages/*/src/*.ts',
    ],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => SERVER_FILE.test(f) && !/\.(test|spec)\.ts$|\.d\.ts$|\/(?:__tests__|generated)\//.test(f));
}

test('no second implementation of the agent policy decision or allowlist matcher (#461)', () => {
  const files = candidateFiles();
  for (const f of [HOME, ...GATE_SITES]) assert.ok(files.includes(f), `expected ${f} among the scanned files`);
  const found = files.flatMap((f) => offenders(f, readFileSync(join(ROOT, f), 'utf8')));
  assert.deepEqual(found, [], `One decision for the §15 kill switch (#461):\n${found.join('\n')}`);
});

test('every agent-policy gate site decides with the shared function', () => {
  const missing = GATE_SITES.filter((f) => {
    const src = stripComments(readFileSync(join(ROOT, f), 'utf8'));
    return !/\bagentPolicyDecision\s*\(/.test(src) || !/from\s+['"]@bigbluebam\/(?:shared|auth-core)['"]/.test(src);
  });
  assert.deepEqual(missing, []);
});

test('the guard flags the pre-#461 shapes and passes the shared call', () => {
  const touch = "import { agentPolicies } from '../db/schema/agent-policies.js';\n";
  const cases = {
    // Positive: the old worker / banter-api shape, where a missing row skipped the gate.
    'a.ts': `${touch}const policy = await load(id);\nif (policy) {\n  if (!policy.enabled) return;\n}\n`,
    // Positive: the old webhook dispatcher shape.
    'b.ts': `${touch}for (const r of rows) {\n  if (r.agent_policy_enabled === false) continue;\n}\n`,
    // Positive: a private matcher.
    'c.ts': 'function matchesGlob(name, pattern) {\n  return pattern === name;\n}\n',
    // Positive: a hand-rolled glob in a file reading allowed_tools.
    'd.ts': "const ok = row.allowed_tools.some((p) => p.endsWith('.*') && name.startsWith(p.slice(0, -2)));\n",
    // Positive: an inline enabled test.
    'e.ts': `${touch}if (agentPolicy?.enabled === true) allow();\n`,
    // Negative: the shared call.
    'f.ts': `${touch}import { agentPolicyDecision } from '@bigbluebam/shared';\nconst gate = agentPolicyDecision('agent', policy, { channel: c });\nif (!gate.allowed) return;\n`,
    // Negative: a null check that feeds the shared decision.
    'g.ts': `${touch}const policy = r.agent_policy_enabled == null ? null : { enabled: r.agent_policy_enabled };\n`,
    // Negative: an unrelated enabled flag in a file with no agent policy.
    'h.ts': 'if (!channel.enabled) return;\nif (!webhookPolicy.enabled) return;\n',
    // Negative: the shared module itself.
    [HOME]: 'export function matchesAllowlist(p, n) {\n  if (p.endsWith(\'.*\')) return true;\n  return !row.enabled;\n}\n',
  };
  const got = Object.entries(cases).map(([f, src]) => [f, offenders(f, src).length]);
  assert.deepEqual(got, [
    ['a.ts', 1],
    ['b.ts', 1],
    ['c.ts', 1],
    ['d.ts', 1],
    ['e.ts', 1],
    ['f.ts', 0],
    ['g.ts', 0],
    ['h.ts', 0],
    [HOME, 0],
  ]);
});

test('the gate sites that read the row do it through the shared reader (#475)', () => {
  const readers = {
    'apps/api/src/services/agent-policy.service.ts': /\breadAgentPolicyGateRow\b/,
    'apps/api/src/services/agent-webhook.service.ts': /\bagentPolicyGateEnabledSql\s*\(/,
    'apps/banter-api/src/services/agent-subscriptions.service.ts': /\breadAgentPolicyGateRow\s*\(/,
    'apps/bolt-api/src/services/webhook-dispatch-hook.ts': /\bagentPolicyGateEnabledSql\s*\(/,
    'apps/worker/src/jobs/banter-pattern-match.job.ts': /\breadAgentPolicyGateRow\s*\(/,
  };
  const missing = Object.entries(readers)
    .filter(([f, re]) => !re.test(stripComments(readFileSync(join(ROOT, f), 'utf8'))))
    .map(([f]) => f);
  assert.deepEqual(missing, []);
  const reader = readFileSync(join(ROOT, READER), 'utf8');
  assert.match(reader, /FROM agent_policy_gate_row\(/, `${READER} must read through agent_policy_gate_row`);
  for (const key of ADMIN_READERS.keys()) {
    const [file, fn] = key.split('#');
    assert.match(readFileSync(join(ROOT, file), 'utf8'), new RegExp(`\\bfunction\\s+${fn}\\b`), `${key} is allowlisted but gone; drop it`);
  }
});

test('the read guard flags a second read of the gate row and passes the shared reader (#475)', () => {
  const gate = "import { agentPolicyDecision } from '@bigbluebam/shared';\n";
  const cases = {
    // Positive: the pre-#475 banter-api shape, an org-bound select in a file that gates.
    'r1.ts': `${gate}async function createSubscription() {\n  const [p] = await db.select().from(agentPolicies).where(x);\n  return agentPolicyDecision('agent', p ?? null, { any: true });\n}\n`,
    // Positive: a hand-written definer subselect (the pre-#475 webhook shape), in any file.
    'r2.ts': 'const q = sql`(SELECT g.enabled FROM agent_policy_gate_row(${col}) g)`;\n',
    // Positive: raw org-bound SQL in a file that gates.
    'r3.ts': `${gate}const r = await db.execute(sql\`SELECT enabled FROM agent_policies WHERE agent_user_id = \${id}\`);\nagentPolicyDecision('agent', r, { any: true });\n`,
    // Negative: the shared reader.
    'r4.ts': `${gate}const p = await readAgentPolicyGateRow({ sql, execute }, id);\nagentPolicyDecision('agent', p, { any: true });\n`,
    // Negative: an org-bound read in a file that does not gate (an admin route).
    'r5.ts': 'const rows = await db.select().from(agentPolicies).where(eq(agentPolicies.org_id, org));\n',
    // Negative: the allowlisted admin reader in the api service.
    'apps/api/src/services/agent-policy.service.ts': `${gate}export async function getPolicy(id) {\n  return db.select().from(agentPolicies).where(x);\n}\n`,
    // Positive: the same file, an org-bound read in a function that is not an admin reader.
    'apps/api/src/services/agent-policy.service.ts#2': `${gate}export async function checkPolicy(id) {\n  return db.select().from(agentPolicies).where(x);\n}\n`,
    // Negative: the shared reader module itself.
    [READER]: 'const raw = await execute(deps.sql`SELECT * FROM agent_policy_gate_row(${id}::uuid)`);\n',
  };
  const got = Object.entries(cases).map(([f, src]) => [f, readOffenders(f.replace(/#\d+$/, ''), src).length]);
  assert.deepEqual(got, [
    ['r1.ts', 1],
    ['r2.ts', 1],
    ['r3.ts', 1],
    ['r4.ts', 0],
    ['r5.ts', 0],
    ['apps/api/src/services/agent-policy.service.ts', 0],
    ['apps/api/src/services/agent-policy.service.ts#2', 1],
    [READER, 0],
  ]);
});
