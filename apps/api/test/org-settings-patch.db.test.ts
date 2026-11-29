import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

// #444 against real Postgres: updateOrganization applies settings as a deep
// merge patch under SELECT ... FOR UPDATE, so concurrent patches of different
// keys both land, and a stale expected_updated_at is refused under the same
// lock. Runs where DATABASE_URL points at a migrated database.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));

const { updateOrganization, OrgStaleWriteError } = await import('../src/services/org.service.js');

const DB_URL = process.env.DATABASE_URL;
const run = DB_URL && !DB_URL.includes('test:test@localhost:5432/test') ? describe : describe.skip;

run('organizations.settings merge patch (real Postgres)', () => {
  // Two clients on purpose (#448): drizzle(client) replaces the client's jsonb serializer
  // with a pass-through, which breaks raw tagged-template SQL that binds objects. The raw
  // client seeds, reads and cleans up; the drizzle client is what the service under test uses.
  const sql = postgres(DB_URL ?? 'postgres://x@localhost/x', { max: 2, onnotice: () => {} });
  const drizzleClient = postgres(DB_URL ?? 'postgres://x@localhost/x', { max: 4, onnotice: () => {} });
  const database = drizzle(drizzleClient) as unknown as Parameters<typeof updateOrganization>[2];
  const tag = `${Date.now()}`;
  let org = '';

  const settingsOf = async () =>
    ((await sql`SELECT settings FROM organizations WHERE id = ${org}`)[0]?.settings ?? {}) as Record<string, unknown>;

  beforeAll(async () => {
    const seed = {
      smtp: { host: 'smtp.example', port: 587, user: 'ops', password: 'pw' },
      permissions: { members_can_create_projects: true },
    };
    [{ id: org }] = await sql`INSERT INTO organizations (name, slug, settings)
                              VALUES ('Settings patch', ${`settings-patch-${tag}`}, ${sql.json(seed)}) RETURNING id`;
  });

  afterAll(async () => {
    if (org) await sql`DELETE FROM organizations WHERE id = ${org}`;
    await sql.end();
    await drizzleClient.end();
  });

  it('keeps smtp and permissions when one other key is patched', async () => {
    await updateOrganization(org, { settings: { beacon: { public_articles: true } } }, database);
    const s = await settingsOf();
    expect(s.smtp).toEqual({ host: 'smtp.example', port: 587, user: 'ops', password: 'pw' });
    expect(s.permissions).toEqual({ members_can_create_projects: true });
    expect(s.beacon).toEqual({ public_articles: true });
  });

  it('merges nested objects and removes keys on null', async () => {
    await updateOrganization(org, { settings: { smtp: { host: 'relay.example' }, beacon: null } }, database);
    const s = await settingsOf();
    expect(s.smtp).toEqual({ host: 'relay.example', port: 587, user: 'ops', password: 'pw' });
    expect('beacon' in s).toBe(false);
  });

  it('lands every concurrent patch of a different key', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        updateOrganization(org, { settings: { [`k${i}`]: i } }, database),
      ),
    );
    const s = await settingsOf();
    for (let i = 0; i < 8; i++) expect(s[`k${i}`]).toBe(i);
    expect(s.permissions).toEqual({ members_can_create_projects: true });
  });

  it('refuses a stale expected_updated_at and writes nothing', async () => {
    await expect(
      updateOrganization(
        org,
        { settings: { smtp: null }, expected_updated_at: '2000-01-01T00:00:00.000Z' },
        database,
      ),
    ).rejects.toBeInstanceOf(OrgStaleWriteError);
    expect((await settingsOf()).smtp).toBeDefined();
  });
});
