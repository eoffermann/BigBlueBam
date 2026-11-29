import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from '../src/engine/context.js';
import { readersMayMany } from '../src/lib/asker.js';
import { cannotOpen, entriesOpenTo } from '../src/lib/policy-access.js';
import { nameVisibility } from '../src/lib/population-visibility.js';
import type { Viewer } from '../src/services/types.js';

// #427: #423 batched the exception and fix-draft citation reads, but the evidence list and
// getEvidence, the questionnaire autofill citations and the population-name checks still asked
// can_access one ref at a time with no aggregate deadline, so a hung api stalled them for as long
// as it liked. They now go through readersMayMany / preflightManyWith: one deduped, bounded,
// deadline-capped pass, failing closed. A never-resolving can_access must come back within the
// deadline with everything hidden.

vi.mock('../src/env.js', () => ({ env: {} }));
vi.mock('../src/db/index.js', () => ({ db: {}, engineConnection: {}, engineReadConnection: {} }));
vi.mock('../src/lib/queue.js', () => ({ enqueueEvaluationRun: vi.fn() }));
vi.mock('@bigbluebam/storage', () => ({ withStorageTimeout: vi.fn() }));
vi.mock('../src/engine/numbers.js', () => ({ loadControlStates: async () => ({ controls: [] }) }));
vi.mock('../src/services/compile-ai.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/compile-ai.service.js')>()),
  resolveLlmProviderId: async () => null,
}));

const { listControlEvidence, getEvidence } = await import('../src/services/evidence.service.js');
const { citableKeys, draftOneAnswer } = await import('../src/services/questionnaire-autofill.service.js');

const skipper: Viewer = { id: 'u-skipper', org_id: 'org-1', role: 'owner', is_superuser: false, auth_method: 'api_key', impersonator_id: null };
const forGilligan: Viewer = { ...skipper, asker_id: 'u-gilligan' };

const never = (_user: string, _type: string, _id: string) => new Promise<boolean>(() => {});
const DEADLINE_MS = 150;
const QUICK_MS = 2000;

/** An orgTx-compatible fake: tagged queries answer by the table they read, tx.unsafe answers `unsafeRows`. */
function engineWith(answer: (sqlText: string) => unknown[], unsafeRows: Record<string, unknown>[] = []): EngineDeps {
  const tx = Object.assign(async (strings: TemplateStringsArray) => answer(strings.join('?')), {
    unsafe: async () => unsafeRows,
    json: (v: unknown) => v,
  });
  const sql = { begin: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) };
  const log = { info() {}, warn: vi.fn(), error() {} };
  return { sql, log, now: () => new Date('2026-11-28T12:00:00Z') } as unknown as EngineDeps;
}

const repo = (i: number) => `castaways/repo-${i}`;

function snapshotRow(i: number) {
  return {
    id: `snap-${i}`,
    control_id: 'c-1',
    assertion_id: 'a-1',
    probe_key: 'change.merge_reviewed',
    probe_version: 1,
    outcome: 'pass',
    population_checked: [repo(i), 'typed/expected-repo'],
    population_unlisted: [repo(i)],
    summary: { merges: 2, unreviewed_merges: 0, window_days: 30, cited_count: 3, repos: [{ repo: repo(i) }] },
    cited_refs: [
      { entity_type: 'github_pr_event', entity_id: `pr-${i}` },
      { entity_type: 'api_key', entity_id: `key-${i}` },
      { entity_type: 'user', entity_id: `u-${i}` },
    ],
    ledger_seq: '9',
    created_at: '2026-11-28T11:00:00Z',
  };
}

/** The evidence reads' queries: the control, its owner (the asker, so detail is open) and the repo-to-project map. */
function evidenceEngine(rows: Record<string, unknown>[]) {
  return engineWith((q) => {
    if (q.includes('SELECT id FROM bastion_controls')) return [{ id: 'c-1' }];
    if (q.includes('SELECT owner_user_id FROM bastion_controls')) return [{ owner_user_id: 'u-gilligan' }];
    if (q.includes('FROM github_integrations')) return rows.map((_, i) => ({ repo: repo(i), project_id: `p-${i}` }));
    return [];
  }, rows);
}

describe('evidence reads cannot be stalled by a hung can_access (#427)', () => {
  it('GET /controls/:id/evidence: 100 snapshots read for an asker return within the deadline, every citation and repo name hidden', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => snapshotRow(i));
    const canAccess = vi.fn(never);
    const engine = evidenceEngine(rows);
    const started = Date.now();
    const out = await listControlEvidence(engine, forGilligan, 'c-1', { limit: 100 } as never, canAccess, { batchDeadlineMs: DEADLINE_MS });

    expect(Date.now() - started).toBeLessThan(QUICK_MS);
    expect(out.data).toHaveLength(100);
    for (const [i, e] of out.data.entries()) {
      expect(e.detail_visible).toBe(true);
      expect(e.cited_refs).toEqual([]);
      expect(e.cited_items).toEqual([]);
      expect(e.hidden_citation_count).toBe(3);
      // The connected repository is hidden; a typed name that is no repository is not project data.
      expect(e.population_checked).toEqual(['typed/expected-repo']);
      expect(e.population_unlisted).toEqual([]);
      expect(e.population_hidden_count).toBe(1);
      expect(JSON.stringify(e)).not.toContain(repo(i));
    }
    // One shared deadline, bounded fan-out: the hung first batch was abandoned and nothing past
    // it was asked, across the citation pass and the population pass together.
    expect(canAccess.mock.calls.length).toBeLessThanOrEqual(16);
    expect(canAccess.mock.calls.every(([user]) => user === 'u-skipper')).toBe(true);
    expect(engine.log.warn).toHaveBeenCalled();
  });

  it('GET /evidence/:id: one snapshot returns within the deadline with its citations and repo names hidden', async () => {
    const canAccess = vi.fn(never);
    const started = Date.now();
    const out = await getEvidence(evidenceEngine([snapshotRow(0)]), forGilligan, 'snap-0', canAccess, { batchDeadlineMs: DEADLINE_MS });
    expect(Date.now() - started).toBeLessThan(QUICK_MS);
    expect(out.data.cited_refs).toEqual([]);
    expect(out.data.hidden_citation_count).toBe(3);
    expect(out.data.population_checked).toEqual(['typed/expected-repo']);
  });

  it('keeps the hidden counts when can_access answers: the caller sees what both readers may see', async () => {
    const rows = [snapshotRow(0), snapshotRow(1)];
    // Gilligan may open neither repo-1's project nor its key; Skipper may open everything.
    const canAccess = vi.fn(async (user: string, _type: string, id: string) => user === 'u-skipper' || !id.endsWith('-1'));
    const out = await listControlEvidence(evidenceEngine(rows), forGilligan, 'c-1', { limit: 10 } as never, canAccess);
    const [first, second] = out.data;
    expect(first?.cited_refs.map((r) => r.entity_id)).toEqual(['pr-0', 'key-0', 'u-0']);
    expect(first?.hidden_citation_count).toBe(0);
    expect(first?.population_checked).toEqual([repo(0), 'typed/expected-repo']);
    expect(second?.cited_refs).toEqual([]);
    expect(second?.hidden_citation_count).toBe(3);
    expect(second?.population_hidden_count).toBe(1);
  });
});

describe('population checks are batched under one deadline (#427)', () => {
  it('nameVisibility: 40 repositories in 40 projects come back within the deadline, every connected name hidden', async () => {
    const names = Array.from({ length: 40 }, (_, i) => repo(i));
    const projects = new Map(names.map((n, i) => [n, [`p-${i}`]]));
    const canAccess = vi.fn(never);
    const started = Date.now();
    const visible = await nameVisibility(canAccess, forGilligan, [...names, 'blip'], projects, { batchDeadlineMs: DEADLINE_MS });
    expect(Date.now() - started).toBeLessThan(QUICK_MS);
    expect(names.filter(visible)).toEqual([]);
    expect(visible('blip')).toBe(true);
    expect(canAccess.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('asks once per distinct project, for the caller then the asker', async () => {
    const projects = new Map([
      [repo(0), ['p-shared']],
      [repo(1), ['p-shared', 'p-howell']],
    ]);
    const canAccess = vi.fn(async (user: string, _type: string, id: string) => user === 'u-skipper' || id !== 'p-howell');
    const visible = await nameVisibility(canAccess, forGilligan, [repo(0), repo(1)], projects);
    expect([repo(0), repo(1)].filter(visible)).toEqual([repo(0), repo(1)]);
    expect(canAccess.mock.calls.filter(([u]) => u === 'u-skipper')).toHaveLength(2);
  });

  it('cannotOpen and entriesOpenTo: a hung can_access counts everyone as unable to open, within the deadline', async () => {
    const people = Array.from({ length: 30 }, (_, i) => `person-${i}`);
    const started = Date.now();
    expect(await cannotOpen(vi.fn(never), 'entry-1', people, { batchDeadlineMs: DEADLINE_MS })).toEqual(people);
    expect(await entriesOpenTo(vi.fn(never), 'u-skipper', ['e1', 'e2'], { batchDeadlineMs: DEADLINE_MS })).toEqual(new Set());
    expect(Date.now() - started).toBeLessThan(QUICK_MS);
  });
});

describe('questionnaire autofill citations are batched under one deadline (#427)', () => {
  /** The retrieval queries draftOneAnswer runs: one control, one policy, one reusable library answer. */
  const autofillEngine = () =>
    engineWith((q) => {
      if (q.includes('FROM bastion_controls c, to_tsquery')) return [{ id: 'c-1', title: 'Access reviews', summary: 'Access is reviewed', rank: 0.5 }];
      if (q.includes('FROM bastion_policies p')) return [{ id: 'pol-1', title: 'Security policy', rank: 0.3 }];
      if (q.includes('FROM bastion_answer_library')) {
        return [
          {
            id: 'l-1',
            question_text: 'Do you review access?',
            answer_text: 'Yes, quarterly.',
            yes_no: true,
            cited_refs: [{ entity_type: 'bastion.control', entity_id: 'c-9' }],
            rank: 0.9,
          },
        ];
      }
      return [];
    });
  const deps = (canAccess: (u: string, t: string, id: string) => Promise<boolean>) =>
    ({ engine: autofillEngine(), canAccess, llm: {}, permits: {}, sleep: async () => undefined }) as never;

  it('draftOneAnswer: a hung can_access for an agent drafting for a person returns within the deadline, nothing cited', async () => {
    const canAccess = vi.fn(never);
    const started = Date.now();
    const out = await draftOneAnswer(deps(canAccess), skipper, { question: 'Do you review access quarterly?', answer_kind: 'yes_no' } as never, 1000, 'u-gilligan', {
      batchDeadlineMs: DEADLINE_MS,
    });
    expect(Date.now() - started).toBeLessThan(QUICK_MS);
    expect(out.data.citations).toEqual([]);
    expect(out.data.cited_refs).toEqual([]);
    expect(canAccess.mock.calls.length).toBeGreaterThan(0);
    expect(canAccess.mock.calls.length).toBeLessThanOrEqual(8);
    expect(canAccess.mock.calls.every(([user]) => user === 'u-skipper')).toBe(true);
  });

  it('citableKeys: the intersection of reader and asker, in bandAnswer key form', async () => {
    const cands = [
      { handle: 'C1', kind: 'control', refs: [{ entity_type: 'bastion.control', entity_id: 'c-1' }], title: 't', text: '', rank: 1 },
      { handle: 'P1', kind: 'policy', refs: [{ entity_type: 'bastion.policy', entity_id: 'howell-policy' }], title: 't', text: '', rank: 1 },
    ] as never;
    const canAccess = vi.fn(async (user: string, _t: string, id: string) => user === 'u-skipper' || !id.startsWith('howell'));
    expect(await citableKeys(canAccess, { id: 'u-skipper' }, cands)).toEqual(new Set(['bastion.control:c-1', 'bastion.policy:howell-policy']));
    expect(await citableKeys(canAccess, { id: 'u-skipper', asker_id: 'u-gilligan' }, cands)).toEqual(new Set(['bastion.control:c-1']));
  });

  it('a slice cache reuses confirmed verdicts and never caches a refusal from a pass that hit its deadline', async () => {
    const control = { entity_type: 'bastion.control', entity_id: 'c-1' };
    const refs = [control];
    const cache = new Map<string, boolean>();
    const hung = vi.fn(never);
    const first = await readersMayMany(hung, { id: 'u-gilligan' }, refs, { batchDeadlineMs: DEADLINE_MS, cache });
    expect(first(control)).toBe(false);
    expect(cache.size).toBe(0);

    const answering = vi.fn(async () => true);
    expect((await readersMayMany(answering, { id: 'u-gilligan' }, refs, { cache }))(control)).toBe(true);
    expect((await readersMayMany(answering, { id: 'u-gilligan' }, refs, { cache }))(control)).toBe(true);
    expect(answering).toHaveBeenCalledTimes(1);

    const refusing = vi.fn(async () => false);
    const other = [{ entity_type: 'bastion.policy', entity_id: 'p-1' }];
    await readersMayMany(refusing, { id: 'u-gilligan' }, other, { cache });
    await readersMayMany(refusing, { id: 'u-gilligan' }, other, { cache });
    expect(refusing).toHaveBeenCalledTimes(1);
  });
});
