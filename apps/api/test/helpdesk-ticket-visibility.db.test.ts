import { afterAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';

// Who sees a helpdesk ticket (helpdesk-ticket-access.ts), against a real,
// migrated Postgres. Every case runs in a transaction that is rolled back.
// Skips only when no DATABASE_URL is set or the database is unreachable.
//
// A ticket with no project is in its requester's org (helpdesk_users.org_id)
// and is seen there only by helpdesk agents (owner, admin, a member with a
// live agent key) and participants (a Bam user who posted on it as an agent,
// or the assignee of its linked task). A user of another org is refused on
// every surface: can_access, the attachment metadata routes and the unified
// activity feed. The single and bulk visibility checks agree.

const holder = vi.hoisted(() => ({
  tx: null as null | Record<string, unknown>,
  user: null as null | Record<string, unknown>,
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://unused', SESSION_SECRET: 'a'.repeat(32) },
}));
vi.mock('../src/db/index.js', () => ({
  db: new Proxy(
    {},
    {
      get(_t, prop) {
        if (!holder.tx) throw new Error('no transaction');
        const v = holder.tx[prop as string];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(holder.tx) : v;
      },
    },
  ),
  connection: { end: async () => undefined },
}));
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn() }));
vi.mock('../src/services/upload.service.js', () => ({ getFileUrl: () => 'http://files.invalid/x' }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = holder.user;
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));

import { loadAskerVisibility, preflightAccess } from '../src/services/visibility.service.js';
import visibilityRoutes from '../src/routes/visibility.routes.js';
import attachmentMetaRoutes from '../src/routes/attachment-meta.routes.js';
import activityUnifiedRoutes from '../src/routes/activity-unified.routes.js';

const url = process.env.DATABASE_URL;
let client: ReturnType<typeof postgres> | null = null;
let reachable = false;
if (url) {
  client = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await client`select 1`;
    reachable = true;
  } catch {
    reachable = false;
  }
}

afterAll(async () => {
  await client?.end({ timeout: 5 });
});

class Rollback extends Error {}

type Tx = { execute: (q: SQL) => Promise<unknown> };

async function inTx(fn: (tx: Tx) => Promise<void>) {
  if (!client) throw new Error('no database');
  const ddb = drizzle(client);
  try {
    await ddb.transaction(async (tx) => {
      holder.tx = tx as unknown as Record<string, unknown>;
      await fn(tx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    holder.tx = null;
  }
}

async function one(tx: Tx, q: SQL): Promise<string> {
  const rows = (await tx.execute(q)) as unknown as Array<{ id: string }>;
  const id = rows[0]?.id;
  if (!id) throw new Error('insert returned no row');
  return id;
}

const GROUP = {
  owner: '11111111-1111-4111-8111-111111111111',
  member: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  guest: '55555555-5555-4555-8555-555555555555',
} as const;

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const orgA = await one(tx, sql`insert into organizations (name, slug) values (${`A ${tag}`}, ${`ta-${tag}`}) returning id`);
  const orgB = await one(tx, sql`insert into organizations (name, slug) values (${`B ${tag}`}, ${`tb-${tag}`}) returning id`);
  let n = 0;
  const makeUser = async (memberships: Array<[string, keyof typeof GROUP]>) => {
    n++;
    const id = await one(
      tx,
      sql`insert into users (org_id, email, display_name) values (${memberships[0]![0]}, ${`u${n}-${tag}@example.com`}, ${`U${n}`}) returning id`,
    );
    for (const [org, role] of memberships) {
      await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${org})`);
      await tx.execute(sql`
        insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
        values (${id}, ${GROUP[role]}, 'org', ${org}) on conflict do nothing`);
    }
    return id;
  };
  // A helpdesk agent key is issued for one org (migration 0429).
  const addKey = async (userId: string, orgId: string) => {
    await tx.execute(sql`
      insert into helpdesk_agent_api_keys (bbb_user_id, org_id, name, key_hash, key_prefix)
      values (${userId}, ${orgId}, 'agent key', ${`hash-${tag}-${userId}`}, 'hdag_')`);
  };

  const ownerB = await makeUser([[orgB, 'owner']]);
  const keyMemberB = await makeUser([[orgB, 'member']]);
  await addKey(keyMemberB, orgB);
  const plainMemberB = await makeUser([[orgB, 'member']]);
  const viewerB = await makeUser([[orgB, 'viewer']]);
  const participantB = await makeUser([[orgB, 'member']]);
  const assigneeB = await makeUser([[orgB, 'member']]);
  const memberA = await makeUser([[orgA, 'member']]);
  const ownerA = await makeUser([[orgA, 'owner']]);
  await addKey(ownerA, orgA);
  // Owner in B and a member of A, so org-A callers can name them as actor.
  const agentBoth = await makeUser([[orgB, 'owner'], [orgA, 'member']]);

  const customerB = await one(
    tx,
    sql`insert into helpdesk_users (org_id, email, display_name, password_hash)
        values (${orgB}, ${`cb-${tag}@example.com`}, 'Customer B', 'x') returning id`,
  );
  const projectB = await one(
    tx,
    sql`insert into projects (org_id, name, slug) values (${orgB}, 'Support', ${`tp-${tag}`}) returning id`,
  );
  const taskB = await one(
    tx,
    sql`insert into tasks (project_id, title, assignee_id, human_id) values (${projectB}, 'Follow up', ${assigneeB}, ${`T-${tag}`}) returning id`,
  );
  const ticketB = await one(
    tx,
    sql`insert into tickets (helpdesk_user_id, subject, description, task_id)
        values (${customerB}, 'Billing question', 'Org B customer', ${taskB}) returning id`,
  );
  await tx.execute(sql`
    insert into ticket_messages (ticket_id, author_type, author_id, author_name, body)
    values (${ticketB}, 'agent', ${participantB}, 'Participant', 'On it')`);
  await tx.execute(sql`
    insert into ticket_activity_log (ticket_id, actor_type, actor_id, action, details)
    values (${ticketB}, 'agent', ${agentBoth}, 'ticket.replied', '{"note":"reply in org B"}'::jsonb)`);
  const attachmentB = await one(
    tx,
    sql`insert into helpdesk_ticket_attachments (ticket_id, uploaded_by, filename, content_type, size_bytes, storage_key, scan_status)
        values (${ticketB}, ${customerB}, 'invoice.pdf', 'application/pdf', 10, ${`k-${tag}`}, 'clean') returning id`,
  );

  // Viewer and Guest participants of ticketB (posted on it as an agent,
  // e.g. before being demoted), and a Guest assigned the task linked to a
  // second unlinked ticket.
  const guestParticipantB = await makeUser([[orgB, 'guest']]);
  const viewerParticipantB = await makeUser([[orgB, 'viewer']]);
  for (const author of [guestParticipantB, viewerParticipantB]) {
    await tx.execute(sql`
      insert into ticket_messages (ticket_id, author_type, author_id, author_name, body)
      values (${ticketB}, 'agent', ${author}, 'Former agent', 'Earlier reply')`);
  }
  const guestAssigneeB = await makeUser([[orgB, 'guest']]);
  const taskB2 = await one(
    tx,
    sql`insert into tasks (project_id, title, assignee_id, human_id) values (${projectB}, 'Guest follow up', ${guestAssigneeB}, ${`T2-${tag}`}) returning id`,
  );
  const ticketB2 = await one(
    tx,
    sql`insert into tickets (helpdesk_user_id, subject, description, task_id)
        values (${customerB}, 'Refund', 'Org B customer', ${taskB2}) returning id`,
  );
  await tx.execute(sql`
    insert into ticket_activity_log (ticket_id, actor_type, action) values (${ticketB2}, 'system', 'ticket.created')`);
  // A Member who posted on that ticket as an agent keeps access (control).
  const memberParticipantB2 = await makeUser([[orgB, 'member']]);
  await tx.execute(sql`
    insert into ticket_messages (ticket_id, author_type, author_id, author_name, body)
    values (${ticketB2}, 'agent', ${memberParticipantB2}, 'Member', 'Reply')`);
  return {
    orgA, orgB, ownerB, keyMemberB, plainMemberB, viewerB, participantB, assigneeB,
    memberA, ownerA, agentBoth, ticketB, attachmentB,
    guestParticipantB, viewerParticipantB, guestAssigneeB, ticketB2, memberParticipantB2,
  };
}

/** The single and the bulk answer for one asker; they must agree. */
async function both(asker: string, org: string, ticket: string) {
  const single = await preflightAccess(asker, 'helpdesk.ticket', ticket, { scopeOrgId: org });
  const view = await loadAskerVisibility(asker, org);
  const bulk = view
    ? (await view.checkMany([{ entity_type: 'helpdesk.ticket', entity_id: ticket }]))[0]
    : { allowed: false, reason: 'not_found' };
  expect(bulk).toEqual(single);
  return single;
}

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  await app.register(visibilityRoutes);
  await app.register(attachmentMetaRoutes);
  await app.register(activityUnifiedRoutes);
  await app.ready();
  return app;
}

describe.skipIf(!reachable)('helpdesk ticket with no project (real Postgres)', () => {
  it('is visible in its org to an owner, an agent-key holder, a participant and the linked task assignee', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const asker of [s.ownerB, s.keyMemberB, s.participantB, s.assigneeB]) {
        expect(await both(asker, s.orgB, s.ticketB)).toEqual({ allowed: true, reason: 'ok', entity_org_id: s.orgB });
      }
    });
  });

  it('is not_found for a plain member or a viewer of its own org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const asker of [s.plainMemberB, s.viewerB]) {
        expect(await both(asker, s.orgB, s.ticketB)).toEqual({ allowed: false, reason: 'not_found' });
      }
    });
  });

  it('is not_found for a member, or an owner with an agent key, of another org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const asker of [s.memberA, s.ownerA]) {
        expect(await both(asker, s.orgA, s.ticketB)).toEqual({ allowed: false, reason: 'not_found' });
      }
    });
  });

  it('is refused to an org-A user on can_access, the attachment routes and the activity feed', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const app = await buildApp();
      try {
        for (const caller of [s.memberA, s.ownerA]) {
          holder.user = { id: caller, org_id: s.orgA, active_org_id: s.orgA, role: 'member', is_superuser: false };

          const access = await app.inject({
            method: 'POST',
            url: '/v1/visibility/can_access',
            payload: { asker_user_id: caller, entity_type: 'helpdesk.ticket', entity_id: s.ticketB },
          });
          expect(access.json().data).toEqual({ allowed: false, reason: 'not_found' });

          const get = await app.inject({ method: 'GET', url: `/v1/attachments/${s.attachmentB}` });
          expect(get.statusCode).toBe(404);
          const list = await app.inject({
            method: 'GET',
            url: `/v1/attachments?entity_type=helpdesk.ticket&entity_id=${s.ticketB}`,
          });
          expect(list.statusCode).toBe(404);

          const byEntity = await app.inject({
            method: 'GET',
            url: `/v1/activity/unified?entity_type=helpdesk.ticket&entity_id=${s.ticketB}`,
          });
          expect(byEntity.statusCode).toBe(200);
          expect(byEntity.json().data).toEqual([]);
          const byActor = await app.inject({
            method: 'GET',
            url: `/v1/activity/unified/by-actor?actor_id=${s.agentBoth}`,
          });
          expect(byActor.statusCode).toBe(200);
          expect(byActor.json().data.filter((r: { entity_id: string }) => r.entity_id === s.ticketB)).toEqual([]);
        }
      } finally {
        await app.close();
        holder.user = null;
      }
    });
  });

  it('shows its activity in its own org to the same people the visibility service allows', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const app = await buildApp();
      try {
        const cases: Array<[string, boolean]> = [
          [s.ownerB, true],
          [s.keyMemberB, true],
          [s.participantB, true],
          [s.assigneeB, true],
          [s.plainMemberB, false],
          [s.viewerB, false],
        ];
        for (const [caller, sees] of cases) {
          holder.user = { id: caller, org_id: s.orgB, active_org_id: s.orgB, role: 'member', is_superuser: false };
          const res = await app.inject({
            method: 'GET',
            url: `/v1/activity/unified?entity_type=helpdesk.ticket&entity_id=${s.ticketB}`,
          });
          expect(res.json().data.length, caller).toBe(sees ? 1 : 0);
          const access = await preflightAccess(caller, 'helpdesk.ticket', s.ticketB, { scopeOrgId: s.orgB });
          expect(access.allowed, caller).toBe(sees);
        }
      } finally {
        await app.close();
        holder.user = null;
      }
    });
  });

  it('denies a Guest or Viewer participant and a Guest linked-task assignee in single, bulk, activity and attachments', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const cases: Array<[string, string]> = [
        [s.guestParticipantB, s.ticketB],
        [s.viewerParticipantB, s.ticketB],
        [s.guestAssigneeB, s.ticketB2],
      ];
      const app = await buildApp();
      try {
        for (const [asker, ticket] of cases) {
          expect(await both(asker, s.orgB, ticket), asker).toEqual({ allowed: false, reason: 'not_found' });
          holder.user = { id: asker, org_id: s.orgB, active_org_id: s.orgB, role: 'guest', is_superuser: false };
          const activity = await app.inject({
            method: 'GET',
            url: `/v1/activity/unified?entity_type=helpdesk.ticket&entity_id=${ticket}`,
          });
          expect(activity.json().data, asker).toEqual([]);
          const list = await app.inject({
            method: 'GET',
            url: `/v1/attachments?entity_type=helpdesk.ticket&entity_id=${ticket}`,
          });
          expect(list.statusCode, asker).toBe(404);
        }
        const get = await app.inject({ method: 'GET', url: `/v1/attachments/${s.attachmentB}` });
        expect(get.statusCode).toBe(404);
      } finally {
        await app.close();
        holder.user = null;
      }
    });
  });

  it('still allows a Member participant, in single, bulk and activity', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.memberParticipantB2, s.orgB, s.ticketB2)).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.orgB,
      });
      const app = await buildApp();
      try {
        holder.user = { id: s.memberParticipantB2, org_id: s.orgB, active_org_id: s.orgB, role: 'member', is_superuser: false };
        const activity = await app.inject({
          method: 'GET',
          url: `/v1/activity/unified?entity_type=helpdesk.ticket&entity_id=${s.ticketB2}`,
        });
        expect(activity.json().data).toHaveLength(1);
      } finally {
        await app.close();
        holder.user = null;
      }
    });
  });

  // The participant floor reads the org role as membershipOrgRole does: a
  // membership with no org-scope group row is a guest, a custom group (no
  // built-in role) is a member.
  it('denies a participant whose membership has no group row, and allows one in a custom group', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const tag = Math.random().toString(36).slice(2, 10);
      const participant = async (label: string) => {
        const id = await one(
          tx,
          sql`insert into users (org_id, email, display_name) values (${s.orgB}, ${`${label}-${tag}@example.com`}, ${label}) returning id`,
        );
        await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${s.orgB})`);
        await tx.execute(sql`
          insert into ticket_messages (ticket_id, author_type, author_id, author_name, body)
          values (${s.ticketB2}, 'agent', ${id}, ${label}, 'Reply')`);
        return id;
      };
      const noRow = await participant('norow');
      const custom = await participant('custom');
      const group = await one(
        tx,
        sql`insert into permission_groups (name, scope_type, scope_id, is_builtin, legacy_role)
            values (${`Custom ${tag}`}, 'org', ${s.orgB}, false, null) returning id`,
      );
      await tx.execute(sql`
        insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
        values (${custom}, ${group}, 'org', ${s.orgB})`);

      expect(await both(noRow, s.orgB, s.ticketB2)).toEqual({ allowed: false, reason: 'not_found' });
      expect(await both(custom, s.orgB, s.ticketB2)).toEqual({ allowed: true, reason: 'ok', entity_org_id: s.orgB });
    });
  });
});
