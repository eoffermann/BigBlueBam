import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from '../src/engine/context.js';
import { readersMayMany } from '../src/lib/asker.js';
import { UnavailableError } from '../src/lib/errors.js';
import type { Viewer } from '../src/services/types.js';

// #438: readersMayMany fails closed when can_access does not answer in time, which is right for a
// read. Two write paths persisted that degraded verdict: approving a questionnaire retired the
// library's fully cited answers and replaced them without the unconfirmed citations, and autofill
// banded a row as if its evidence did not exist and set confidence_band, so it was never redrafted.
// A degraded pass is now reported (verdict.degraded) and neither writer persists it.

vi.mock('../src/env.js', () => ({ env: {} }));
vi.mock('../src/db/index.js', () => ({ db: {}, engineConnection: {}, engineReadConnection: {} }));
vi.mock('../src/lib/queue.js', () => ({ enqueueEvaluationRun: vi.fn() }));
vi.mock('@bigbluebam/storage', () => ({ withStorageTimeout: vi.fn() }));
vi.mock('../src/engine/numbers.js', () => ({ loadControlStates: async () => ({ controls: [] }) }));
vi.mock('../src/services/compile-ai.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/compile-ai.service.js')>()),
  resolveLlmProviderId: async () => null,
}));

const { approveQuestionnaire } = await import('../src/services/questionnaires.service.js');
const { autofillSlice } = await import('../src/services/questionnaire-autofill.service.js');

const skipper: Viewer = { id: 'u-skipper', org_id: 'org-1', role: 'owner', is_superuser: false, auth_method: 'session', impersonator_id: null };

const never = (_user: string, _type: string, _id: string) => new Promise<boolean>(() => {});
const DEADLINE_MS = 150;

interface Seen {
  text: string;
  values: unknown[];
}

/**
 * An orgTx-compatible fake that records every statement. Tagged queries answer through `answer`
 * by their text; tx.unsafe answers through `unsafe`. `inTx` is true while a transaction is open.
 */
function fakeEngine(answer: (text: string, values: unknown[]) => unknown[], unsafe: (text: string) => unknown[] = () => []) {
  const seen: Seen[] = [];
  const state = { inTx: false, canAccessInTx: 0 };
  const tx = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?');
      seen.push({ text, values });
      return answer(text, values);
    },
    {
      unsafe: async (text: string) => {
        seen.push({ text, values: [] });
        return unsafe(text);
      },
      json: (v: unknown) => v,
    },
  );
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
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const engine = { sql, log, now: () => new Date('2026-11-29T12:00:00Z'), leaseMs: 60_000 } as unknown as EngineDeps;
  return { engine, seen, state };
}

describe('readersMayMany reports a degraded pass (#438)', () => {
  const refs = [
    { entity_type: 'bastion.control', entity_id: 'c-1' },
    { entity_type: 'bastion.policy', entity_id: 'p-1' },
  ];

  it('a pass that hits its deadline is degraded; everything unconfirmed stays hidden', async () => {
    const may = await readersMayMany(vi.fn(never), { id: 'u-skipper' }, refs, { batchDeadlineMs: DEADLINE_MS });
    expect(may.degraded).toBe(true);
    expect(refs.filter(may)).toEqual([]);
  });

  it('a throwing check is degraded, and a check that reports its own false as degraded is too', async () => {
    const throwing = vi.fn(async (_u: string, _t: string, _id: string): Promise<boolean> => {
      throw new Error('down');
    });
    expect((await readersMayMany(throwing, { id: 'u-skipper' }, refs)).degraded).toBe(true);

    const reporting = vi.fn(async (_u: string, _t: string, id: string, onDegraded?: () => void) => {
      if (id === 'p-1') {
        onDegraded?.();
        return false;
      }
      return true;
    });
    const may = await readersMayMany(reporting, { id: 'u-skipper' }, refs);
    expect(may.degraded).toBe(true);
    expect(refs.filter(may).map((r) => r.entity_id)).toEqual(['c-1']);
  });

  it('a clean pass with a real refusal is not degraded', async () => {
    const refusing = vi.fn(async (_u: string, _t: string, id: string) => id === 'c-1');
    const may = await readersMayMany(refusing, { id: 'u-skipper' }, refs);
    expect(may.degraded).toBe(false);
    expect(refs.filter(may).map((r) => r.entity_id)).toEqual(['c-1']);
  });
});

describe('approveQuestionnaire never persists a degraded citation verdict (#438)', () => {
  const questionnaire = { id: 'q-1', title: 'Howell Luau vendor review', status: 'in_review', row_count: 2, column_map: null, format: 'csv' };
  const items = [
    {
      id: 'i-1',
      question_text: 'Do you review access quarterly?',
      final_answer: 'Yes, every quarter.',
      final_yes_no: true,
      cited_refs: [
        { entity_type: 'bastion.control', entity_id: 'c-1' },
        { entity_type: 'bastion.policy', entity_id: 'p-1' },
      ],
    },
    { id: 'i-2', question_text: 'Is the radio encrypted?', final_answer: 'Yes.', final_yes_no: true, cited_refs: [{ entity_type: 'bastion.control', entity_id: 'c-2' }] },
  ];

  function approveEngine() {
    return fakeEngine(
      (text) => {
        if (text.includes('SELECT kind, is_active FROM users')) return [{ kind: 'human', is_active: true }];
        if (text.includes('count(*) FILTER')) return [{ low_unreviewed: 0, waiting_on_owner: 0, undrafted: 0, medium_unreviewed: 0 }];
        if (text.includes('FROM bastion_questionnaire_items')) return items;
        if (text.includes('INSERT INTO bastion_outbox') || text.includes('RETURNING')) return [{ id: 'x' }];
        return [];
      },
      (text) => (text.includes('FROM bastion_questionnaires q') ? [questionnaire] : []),
    );
  }
  const writes = (seen: Seen[]) => seen.filter((s) => /\b(UPDATE|INSERT)\b/.test(s.text) && !s.text.includes('set_config'));

  it('a hung can_access answers 503 CITATIONS_UNCONFIRMED, writes nothing and never takes the row lock', async () => {
    const { engine, seen } = approveEngine();
    const canAccess = vi.fn(never);
    const deps = { engine, canAccess, bin: () => ({}) } as never;
    // The pass's own 15 s ceiling is what a hung api hits in production; fake timers make it instant.
    vi.useFakeTimers();
    try {
      const pending = approveQuestionnaire(deps, skipper, 'q-1');
      const settled = pending.then(
        () => null,
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      const err = await settled;
      expect(err).toBeInstanceOf(UnavailableError);
      expect((err as UnavailableError).code).toBe('CITATIONS_UNCONFIRMED');
    } finally {
      vi.useRealTimers();
    }
    expect(writes(seen)).toEqual([]);
    expect(seen.some((s) => s.text.includes('FOR UPDATE'))).toBe(false);
  });

  it('a clean pass approves: the library keeps the citations the approver may see, and can_access runs with no transaction open', async () => {
    const { engine, seen, state } = approveEngine();
    const canAccess = vi.fn(async (_u: string, _t: string, id: string) => {
      if (state.inTx) state.canAccessInTx += 1;
      return id !== 'p-1';
    });
    const deps = { engine, canAccess, bin: () => ({}) } as never;
    await approveQuestionnaire(deps, skipper, 'q-1');
    expect(state.canAccessInTx).toBe(0);
    expect(seen.some((s) => s.text.includes('FOR UPDATE'))).toBe(true);
    const inserts = seen.filter((s) => s.text.includes('INSERT INTO bastion_answer_library'));
    expect(inserts).toHaveLength(2);
    const cited = inserts.map((s) => s.values.find((v) => Array.isArray(v)));
    expect(cited).toEqual([[{ entity_type: 'bastion.control', entity_id: 'c-1' }], [{ entity_type: 'bastion.control', entity_id: 'c-2' }]]);
    expect(seen.some((s) => s.text.includes("SET status = 'approved'"))).toBe(true);
  });
});

describe('autofill leaves a row with a degraded citation pass undrafted for a retry (#438)', () => {
  const qRow = {
    id: 'q-1',
    organization_id: 'org-1',
    title: 'Howell Luau vendor review',
    status: 'answering',
    claimed_by: null,
    heartbeat_at: null,
    slice_token: null,
    row_count: 1,
    rows_done: 0,
    high_count: 0,
    medium_count: 0,
    low_count: 0,
    resume_count: 0,
    owner_user_id: 'u-skipper',
    created_by: 'u-skipper',
    asker: 'u-skipper',
    llm_calls_used: 0,
    ai_failure_streak: 0,
    autofill_generation: 1,
    autofill_use_ai: true,
  };

  function autofillEngine() {
    return fakeEngine((text) => {
      if (text.includes('FROM bastion_questionnaires WHERE organization_id')) return [qRow];
      if (text.includes('SET claimed_by =') && text.includes('gen_random_uuid()')) return [{ id: 'q-1', slice_token: 'tok-1' }];
      if (text.includes('ai_failure_streak = ai_failure_streak + 1')) return [{ ai_failure_streak: 1 }];
      if (text.includes('SELECT id, row_index, sheet_name')) return [{ id: 'i-1', row_index: 1, sheet_name: '', section: null, question_text: 'Do you review access quarterly?', answer_kind: 'yes_no' }];
      if (text.includes('FROM bastion_controls c, to_tsquery')) return [{ id: 'c-1', title: 'Access reviews', summary: 'Access is reviewed', rank: 0.5 }];
      if (text.includes('count(*) FILTER (WHERE confidence_band IS NOT NULL)')) return [{ done: 1, high: 0, medium: 0, low: 1, total: 1 }];
      if (text.includes('SELECT count(*)::int AS n')) return [{ n: 1 }];
      if (text.includes('RETURNING id')) return [{ id: 'q-1' }];
      return [];
    });
  }
  const deps = (engine: EngineDeps, canAccess: (u: string, t: string, id: string) => Promise<boolean>) =>
    ({
      engine,
      canAccess,
      llm: {},
      permits: {},
      sliceLock: { acquire: async () => 'lock', release: async () => undefined },
      background: false,
      sleep: async () => undefined,
      // A short slice: the back-off after the degraded row runs past it, so the next slice retries.
      sliceCutoffMs: 1000,
    }) as never;

  it('a degraded pass sets no confidence_band and counts a failure the next slice retries', async () => {
    const { engine, seen } = autofillEngine();
    const throwing = vi.fn(async (): Promise<boolean> => {
      throw new Error('api unreachable');
    });
    await autofillSlice(deps(engine, throwing), { organization_id: 'org-1', questionnaire_id: 'q-1', claimant: 'w-1' });
    expect(throwing).toHaveBeenCalled();
    expect(seen.some((s) => s.text.includes('SET draft_answer'))).toBe(false);
    expect(seen.some((s) => s.text.includes("SET confidence_band = 'low'"))).toBe(false);
    expect(seen.some((s) => s.text.includes('ai_failure_streak = ai_failure_streak + 1'))).toBe(true);
  });

  it('a clean pass drafts and bands the row as before', async () => {
    const { engine, seen } = autofillEngine();
    const answering = vi.fn(async () => true);
    await autofillSlice(deps(engine, answering), { organization_id: 'org-1', questionnaire_id: 'q-1', claimant: 'w-1' });
    const draft = seen.find((s) => s.text.includes('SET draft_answer'));
    expect(draft).toBeDefined();
    expect(seen.some((s) => s.text.includes('ai_failure_streak = ai_failure_streak + 1'))).toBe(false);
  });
});
