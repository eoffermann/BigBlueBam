import { describe, it, expect, vi } from 'vitest';

// Default deny for Bolt fan-out (services/event-visibility.ts), held over the
// whole event catalog (services/event-catalog.ts):
//   - every entity id the catalog lists in an event's payload is either a
//     subject path the preflight checks, or a covered id with a reason;
//   - every catalog event names at least one subject, or is marked
//     org-level (with a reason) or about particular people;
//   - at runtime, an event that names no subject and is not marked is not
//     delivered to anyone, and neither is a catalog event whose shape names
//     an id with no mapping.
// A new catalog event or payload field fails here until it is mapped.

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
  },
}));

const ORG = '00000000-0000-4000-8000-000000000001';
const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;

let seq = 0;
function uuid(): string {
  seq++;
  return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
}

/**
 * A payload with a fresh UUID at every entity id path the catalog lists,
 * and the first listed value in every enum field.
 */
function payloadFor(fields: Array<{ name: string; enum?: string[] }>, isId: (n: string) => boolean) {
  const payload: Record<string, unknown> = {};
  for (const { name, enum: values } of fields) {
    const id = isId(name) && !name.endsWith('_ids');
    if (!id && !values?.length) continue;
    const parts = name.split('.');
    let cur = payload;
    for (const part of parts.slice(0, -1)) {
      if (typeof cur[part] !== 'object' || cur[part] === null) cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]!] = id ? uuid() : values![0];
  }
  return payload;
}

function allowAll() {
  return vi.fn(async (_url: string, init?: { body?: string }) => {
    void init;
    return new Response(JSON.stringify({ allowed: true }), { status: 200 });
  });
}

describe('event catalog subject coverage', () => {
  it('maps or explains every entity id in every catalog payload', async () => {
    const { getAllEvents } = await import('../src/services/event-catalog.js');
    const { unmappedIdFields } = await import('../src/services/event-visibility.js');
    const missing = getAllEvents().flatMap((def) =>
      unmappedIdFields(def).map((field) => `${def.source}:${def.event_type} ${field}`),
    );
    expect(missing).toEqual([]);
  });

  it('gives every catalog event a subject, or an explicit org-level or participant marking', async () => {
    const { getAllEvents } = await import('../src/services/event-catalog.js');
    const { checkedSubjectFields, ORG_LEVEL_EVENTS, PARTICIPANT_EVENTS } = await import(
      '../src/services/event-visibility.js'
    );
    const bare = getAllEvents()
      .filter((def) => {
        const key = `${def.source}:${def.event_type}`;
        if (key in ORG_LEVEL_EVENTS || key in PARTICIPANT_EVENTS) return false;
        return checkedSubjectFields(def).length === 0;
      })
      .map((def) => `${def.source}:${def.event_type}`);
    expect(bare).toEqual([]);
  });

  it('marks only real catalog events org-level, each with a reason and no subject of its own', async () => {
    const { getAllEvents } = await import('../src/services/event-catalog.js');
    const { checkedSubjectFields, ORG_LEVEL_EVENTS, PARTICIPANT_EVENTS } = await import(
      '../src/services/event-visibility.js'
    );
    const byKey = new Map(getAllEvents().map((d) => [`${d.source}:${d.event_type}`, d]));
    for (const [key, { reason }] of Object.entries(ORG_LEVEL_EVENTS)) {
      const def = byKey.get(key);
      expect(def, `${key} is not in the catalog`).toBeDefined();
      expect(reason.length, `${key} has no reason`).toBeGreaterThan(20);
      // A subject that can be checked must be checked: such an event is not org-level.
      expect(checkedSubjectFields(def!), `${key} names a subject; it is not org-level`).toEqual([]);
      expect(key in PARTICIPANT_EVENTS).toBe(false);
    }
    for (const key of Object.keys(PARTICIPANT_EVENTS)) {
      expect(byKey.has(key), `${key} is not in the catalog`).toBe(true);
    }
  });

  it('gives every org-level event a read gate that is a real read permission, named in its reason', async () => {
    const { ORG_LEVEL_EVENTS } = await import('../src/services/event-visibility.js');
    const { PERMISSIONS_BY_ID } = await import('@bigbluebam/permissions');
    for (const [key, { reason, gate }] of Object.entries(ORG_LEVEL_EVENTS)) {
      if (gate.permission === null) {
        // A REST read with no permission and no viewer floor: membership only.
        expect(gate.viewerFloor, key).toBe(false);
        expect(reason, key).toContain('membership');
        continue;
      }
      const meta = PERMISSIONS_BY_ID.get(gate.permission);
      expect(meta, `${key}: ${gate.permission} is not in the permission catalog`).toBeDefined();
      expect(meta!.is_read, `${key}: ${gate.permission} is not a read permission`).toBe(true);
      expect(reason, key).toContain(gate.permission);
      expect(reason.includes('viewer or higher'), key).toBe(gate.viewerFloor);
    }
  });

  it('at runtime, delivers every catalog event shaped as the catalog says, checking its subjects', async () => {
    const { getAllEvents } = await import('../src/services/event-catalog.js');
    const { extractEventSubjects, isEntityIdField, ORG_LEVEL_EVENTS, PARTICIPANT_EVENTS } = await import(
      '../src/services/event-visibility.js'
    );
    const undeliverable: string[] = [];
    for (const def of getAllEvents()) {
      const key = `${def.source}:${def.event_type}`;
      const out = extractEventSubjects({
        source: def.source,
        eventType: def.event_type,
        payload: payloadFor(def.payload_schema, isEntityIdField),
      });
      if (!out.complete) undeliverable.push(key);
      const marked = key in ORG_LEVEL_EVENTS || key in PARTICIPANT_EVENTS;
      if (!marked && out.subjects.length === 0) undeliverable.push(`${key} (no subject)`);
    }
    expect(undeliverable).toEqual([]);
  });
});

describe('default deny at runtime', () => {
  it('does not deliver an event that names entity ids but has no mapping, even to org members', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = allowAll();
    // Not in the catalog and not mapped: a widget id from bench.
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: { source: 'bench', eventType: 'widget.created', payload: { widget: { id: uuid() } } },
      logger,
      fetchImpl,
    });
    expect(await checker.userCanSeeEvent(uuid())).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not deliver a catalog event whose payload carries none of its subject paths', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = allowAll();
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: { source: 'book', eventType: 'booking.created', payload: { booking: { title: 'Intro call' } } },
      logger,
      fetchImpl,
    });
    expect(await checker.userCanSeeEvent(uuid())).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not deliver a catalog event whose shape names an id with no mapping', async () => {
    const { extractEventSubjects, unmappedIdFields } = await import('../src/services/event-visibility.js');
    const def = {
      source: 'book',
      event_type: 'booking.created',
      description: 'test',
      payload_schema: [
        { name: 'booking.id', type: 'uuid', description: '' },
        { name: 'booking.room_id', type: 'uuid', description: '' },
      ],
    };
    expect(unmappedIdFields(def)).toEqual(['booking.room_id']);
    vi.resetModules();
    vi.doMock('../src/services/event-catalog.js', () => ({
      getEventDefinition: (s: string, e: string) => (s === def.source && e === def.event_type ? def : undefined),
    }));
    const fresh = await import('../src/services/event-visibility.js');
    const out = fresh.extractEventSubjects({
      source: 'book',
      eventType: 'booking.created',
      payload: { booking: { id: uuid(), room_id: uuid() } },
    });
    expect(out.subjects).toHaveLength(1);
    expect(out.complete).toBe(false);
    vi.doUnmock('../src/services/event-catalog.js');
    vi.resetModules();
    // With the real catalog the same event is deliverable.
    expect(
      extractEventSubjects({ source: 'book', eventType: 'booking.created', payload: { booking: { id: uuid() } } })
        .complete,
    ).toBe(true);
  });

  it('delivers an org-level event on org membership and its read gate, and not on membership alone', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const answering = (gatePasses: boolean) =>
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}');
        const allowed = body.entity_type === 'org' || (body.entity_type === 'org.read_gate' && gatePasses);
        return new Response(JSON.stringify({ allowed }), { status: 200 });
      });
    const event = { source: 'brief', eventType: 'document.cleanup_completed', payload: { purged_documents: 3 } };
    const passes = answering(true);
    const ok = createEventVisibilityChecker({ orgId: ORG, event, logger, fetchImpl: passes });
    expect(await ok.userCanSeeEvent(uuid())).toBe(true);
    expect(passes).toHaveBeenCalledTimes(2); // org + read gate
    const fails = answering(false);
    const refused = createEventVisibilityChecker({ orgId: ORG, event, logger, fetchImpl: fails });
    expect(await refused.userCanSeeEvent(uuid())).toBe(false);
  });

  it('refuses an org-level event whose gate names a viewer floor but no permission, rather than drop the floor', async () => {
    const { ORG_LEVEL_EVENTS, createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const table = ORG_LEVEL_EVENTS as Record<string, unknown>;
    const key = 'bureau:status.changed';
    const original = table[key];
    // A shape the OrgReadGate type rejects, forced in at runtime.
    table[key] = { reason: 'floor only', gate: { permission: null, viewerFloor: true } };
    try {
      const fetchImpl = allowAll();
      const checker = createEventVisibilityChecker({
        orgId: ORG,
        event: { source: 'bureau', eventType: 'status.changed', payload: {} },
        logger,
        fetchImpl,
      });
      expect(await checker.userCanSeeEvent(uuid())).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      table[key] = original;
    }
  });

  it('delivers an org-level event whose REST read checks membership only on membership', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}');
      return new Response(JSON.stringify({ allowed: body.entity_type === 'org' }), { status: 200 });
    });
    const checker = createEventVisibilityChecker({
      orgId: ORG,
      event: { source: 'bureau', eventType: 'status.changed', payload: { status: { current: 'busy' } } },
      logger,
      fetchImpl,
    });
    expect(await checker.userCanSeeEvent(uuid())).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
