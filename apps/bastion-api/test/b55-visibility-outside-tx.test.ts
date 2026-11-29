import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from '../src/engine/context.js';
import type { Viewer } from '../src/services/types.js';

// #441 (the #293 rule): no can_access wait while a transaction is open. #427 capped the batched
// citation and population checks at 15 s, but the evidence reads and the questionnaire item and
// answer-library reads still made them inside orgTx, holding a connection (a reserved one under
// BBB_RLS_ENFORCE=1) and, for the library update, a row lock for the whole wait. Each read now
// reads in the transaction, commits, then asks. The fake engine below counts every can_access
// call made while its transaction is open; it must stay at zero.

vi.mock('../src/env.js', () => ({ env: {} }));
vi.mock('../src/db/index.js', () => ({ db: {}, engineConnection: {}, engineReadConnection: {} }));
vi.mock('../src/lib/queue.js', () => ({ enqueueEvaluationRun: vi.fn() }));
vi.mock('@bigbluebam/storage', () => ({ withStorageTimeout: vi.fn() }));

const { listControlEvidence, getEvidence } = await import('../src/services/evidence.service.js');
const { listItems, listAnswerLibrary, updateAnswerLibrary } = await import('../src/services/questionnaires.service.js');

const skipper: Viewer = { id: 'u-skipper', org_id: 'org-1', role: 'owner', is_superuser: false, auth_method: 'session', impersonator_id: null };

/** An orgTx-compatible fake that knows when its transaction is open. */
function fakeEngine(answer: (text: string) => unknown[], unsafe: (text: string) => unknown[]) {
  const state = { inTx: false, canAccessInTx: 0, canAccessCalls: 0 };
  const tx = Object.assign(async (strings: TemplateStringsArray) => answer(strings.join('?')), {
    unsafe: async (text: string) => unsafe(text),
    json: (v: unknown) => v,
  });
  const sql = {
    begin: async (fn: (t: unknown) => Promise<unknown>) => {
      state.inTx = true;
      try {
        return await fn(tx);
      } finally {
        state.inTx = false;
      }
    },
  };
  const engine = { sql, log: { info() {}, warn: vi.fn(), error() {} }, now: () => new Date('2026-11-29T12:00:00Z') } as unknown as EngineDeps;
  const canAccess = vi.fn(async (_user: string, _type: string, id: string) => {
    state.canAccessCalls += 1;
    if (state.inTx) state.canAccessInTx += 1;
    return !id.startsWith('howell');
  });
  return { engine, state, canAccess };
}

const snapshot = {
  id: 'snap-1',
  control_id: 'c-1',
  assertion_id: 'a-1',
  probe_key: 'change.merge_reviewed',
  probe_version: 1,
  outcome: 'pass',
  population_checked: ['castaways/radio', 'howell/finances'],
  population_unlisted: [],
  summary: { merges: 2, unreviewed_merges: 0, window_days: 30, cited_count: 2, repos: [{ repo: 'castaways/radio' }] },
  cited_refs: [
    { entity_type: 'github_pr_event', entity_id: 'radio-pr' },
    { entity_type: 'api_key', entity_id: 'howell-key' },
  ],
  ledger_seq: '9',
  created_at: '2026-11-29T11:00:00Z',
};

function evidenceEngine() {
  return fakeEngine(
    (q) => {
      if (q.includes('SELECT id FROM bastion_controls')) return [{ id: 'c-1' }];
      if (q.includes('SELECT owner_user_id FROM bastion_controls')) return [{ owner_user_id: 'u-skipper' }];
      if (q.includes('FROM github_integrations')) {
        return [
          { repo: 'castaways/radio', project_id: 'p-radio' },
          { repo: 'howell/finances', project_id: 'howell-project' },
        ];
      }
      return [];
    },
    () => [snapshot],
  );
}

describe('evidence reads ask can_access with no transaction open (#441)', () => {
  it('GET /controls/:id/evidence', async () => {
    const { engine, state, canAccess } = evidenceEngine();
    const out = await listControlEvidence(engine, skipper, 'c-1', { limit: 10 } as never, canAccess);
    expect(state.canAccessCalls).toBeGreaterThan(0);
    expect(state.canAccessInTx).toBe(0);
    const [e] = out.data;
    expect(e?.cited_refs.map((r) => r.entity_id)).toEqual(['radio-pr']);
    expect(e?.hidden_citation_count).toBe(1);
    expect(e?.population_checked).toEqual(['castaways/radio']);
  });

  it('GET /evidence/:id', async () => {
    const { engine, state, canAccess } = evidenceEngine();
    const out = await getEvidence(engine, skipper, 'snap-1', canAccess);
    expect(state.canAccessCalls).toBeGreaterThan(0);
    expect(state.canAccessInTx).toBe(0);
    expect(out.data.cited_refs.map((r) => r.entity_id)).toEqual(['radio-pr']);
    expect(out.data.population_checked).toEqual(['castaways/radio']);
  });
});

describe('questionnaire item and answer-library reads ask can_access with no transaction open (#441)', () => {
  const cited = [
    { entity_type: 'bastion.control', entity_id: 'c-1' },
    { entity_type: 'bastion.policy', entity_id: 'howell-policy' },
  ];
  const item = {
    id: 'i-1',
    sheet_name: '',
    row_index: 1,
    question_text: 'Do you review access quarterly?',
    confidence: 0.8,
    confidence_band: 'high',
    review_status: 'pending',
    dropped_citation_count: 0,
    band_reasons: [],
    cited_refs: cited,
  };
  const libraryRow = { id: 'l-1', question_text: 'Do you review access?', answer_text: 'Yes.', yes_no: true, cited_refs: cited, stale: false, rank: 0 };

  function questionnaireEngine() {
    return fakeEngine(
      (q) => {
        if (q.includes('count(*) FILTER')) return [{ low_unreviewed: 0, waiting_on_owner: 0, undrafted: 0, medium_unreviewed: 0 }];
        if (q.includes('FROM bastion_controls')) return [{ id: 'c-1', title: 'Access reviews', state: 'passing' }];
        if (q.includes('SELECT id FROM bastion_answer_library')) return [{ id: 'l-1' }];
        if (q.includes('FROM bastion_answer_library l')) return [libraryRow];
        return [];
      },
      (text) => {
        if (text.includes('FROM bastion_questionnaires q')) return [{ id: 'q-1', status: 'in_review' }];
        if (text.includes('FROM bastion_questionnaire_items i')) return [item];
        if (text.includes('FROM bastion_answer_library l')) return [libraryRow];
        return [];
      },
    );
  }

  it('GET /questionnaires/:id/items', async () => {
    const { engine, state, canAccess } = questionnaireEngine();
    const out = await listItems({ engine, canAccess } as never, skipper, 'q-1', {} as never);
    expect(state.canAccessCalls).toBeGreaterThan(0);
    expect(state.canAccessInTx).toBe(0);
    expect(out.data[0]?.cited_refs.map((r) => r.entity_id)).toEqual(['c-1']);
    expect(out.data[0]?.hidden_citation_count).toBe(1);
  });

  it('GET /answer-library', async () => {
    const { engine, state, canAccess } = questionnaireEngine();
    const out = await listAnswerLibrary({ engine, canAccess } as never, skipper, { limit: 10 } as never);
    expect(state.canAccessInTx).toBe(0);
    expect(out.data[0]?.cited_refs.map((r) => r.entity_id)).toEqual(['c-1']);
  });

  it('PATCH /answer-library/:id: the row lock is released before can_access is asked', async () => {
    const { engine, state, canAccess } = questionnaireEngine();
    const out = await updateAnswerLibrary({ engine, canAccess } as never, skipper, 'l-1', { stale: false } as never);
    expect(state.canAccessCalls).toBeGreaterThan(0);
    expect(state.canAccessInTx).toBe(0);
    expect(out.data.hidden_citation_count).toBe(1);
  });
});
