import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';

// Migration 0400 against a real, migrated Postgres (CI's test job and the
// local suite both apply every migration before tests). Each case runs in a
// transaction that is rolled back. Skips only when no DATABASE_URL is set or
// the database is unreachable; if the database is up but 0400 is missing the
// cases fail, which is the point.

const url = process.env.DATABASE_URL;
let sql: ReturnType<typeof postgres> | null = null;
let reachable = false;
if (url) {
  sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`select 1`;
    reachable = true;
  } catch {
    reachable = false;
  }
}

afterAll(async () => {
  await sql?.end({ timeout: 5 });
});

class Rollback extends Error {}

async function inTx(fn: (tx: postgres.TransactionSql) => Promise<void>) {
  if (!sql) throw new Error('no database');
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

async function makeUser(tx: postgres.TransactionSql) {
  const tag = Math.random().toString(36).slice(2, 10);
  const [org] = await tx`
    insert into organizations (name, slug) values (${`Dev ${tag}`}, ${`dev-${tag}`}) returning id`;
  const [user] = await tx`
    insert into users (org_id, email, display_name)
    values (${org?.id}, ${`dev-${tag}@example.com`}, 'Dev') returning id`;
  return user?.id as string;
}

async function makeDeviceSession(tx: postgres.TransactionSql, userId: string, hash: string) {
  const [row] = await tx`
    insert into sessions (id, user_id, expires_at, kind, token_hash, device_id, device_name, platform)
    values (${`dev_${hash.slice(0, 16)}`}, ${userId}, now() + interval '30 days', 'device',
            ${hash}, gen_random_uuid(), 'Test iPhone', 'ios')
    returning id, device_id, expires_at`;
  if (!row) throw new Error('insert returned no row');
  return row;
}

describe.skipIf(!reachable)('migration 0400 device sessions (real Postgres)', () => {
  it('records a tombstone when a device session is deleted', async () => {
    await inTx(async (tx) => {
      const userId = await makeUser(tx);
      const s = await makeDeviceSession(tx, userId, 'a'.repeat(64));
      await tx`delete from sessions where id = ${s.id}`;
      const [rev] = await tx`
        select token_hash, user_id, device_id, expires_at
        from device_session_revocations where token_hash = ${'a'.repeat(64)}`;
      expect(rev?.user_id).toBe(userId);
      expect(rev?.device_id).toBe(s.device_id);
      expect(new Date(rev?.expires_at).getTime()).toBe(new Date(s.expires_at).getTime());
    });
  });

  it('records a tombstone when the user is deleted (cascade)', async () => {
    await inTx(async (tx) => {
      const userId = await makeUser(tx);
      await makeDeviceSession(tx, userId, 'b'.repeat(64));
      await tx`delete from users where id = ${userId}`;
      const rows = await tx`select 1 from device_session_revocations where token_hash = ${'b'.repeat(64)}`;
      expect(rows.length).toBe(1);
    });
  });

  it('does not record web sessions', async () => {
    await inTx(async (tx) => {
      const userId = await makeUser(tx);
      await tx`insert into sessions (id, user_id, expires_at) values ('web_x', ${userId}, now() + interval '1 day')`;
      const [web] = await tx`select kind, token_hash from sessions where id = 'web_x'`;
      expect(web?.kind).toBe('web');
      await tx`delete from sessions where id = 'web_x'`;
      const [{ n }] = await tx`select count(*)::int as n from device_session_revocations where user_id = ${userId}`;
      expect(n).toBe(0);
    });
  });

  it('rejects a device row without a token hash', async () => {
    await inTx(async (tx) => {
      const id = await makeUser(tx);
      await expect(
        tx`insert into sessions (id, user_id, expires_at, kind, device_id)
           values ('dev_nohash', ${id}, now(), 'device', gen_random_uuid())`,
      ).rejects.toThrow(/sessions_device_fields_check/);
    });
  });

  it('rejects a duplicate token hash', async () => {
    await inTx(async (tx) => {
      const id = await makeUser(tx);
      await makeDeviceSession(tx, id, 'c'.repeat(64));
      await expect(
        tx`insert into sessions (id, user_id, expires_at, kind, token_hash, device_id)
           values ('dev_dup', ${id}, now(), 'device', ${'c'.repeat(64)}, gen_random_uuid())`,
      ).rejects.toThrow(/sessions_token_hash_uidx/);
    });
  });
});
