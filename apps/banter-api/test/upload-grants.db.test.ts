/**
 * Issue #156: the attachment re-attach attack, against a real migrated database.
 *
 * Alice saw the key of a file posted in private channel #exec, then lost access to
 * #exec. She posts a message in a channel she can still post to, attaching that
 * key, hoping to download it through the channel-authorized attachment route.
 * claimAttachmentKeys must refuse that, and originalChannelForKey (the download
 * route's check) must point at #exec, never at her channel.
 *
 * Runs whenever DATABASE_URL points at a migrated database (the Test workflow's
 * Postgres service, or the compose stack); skips otherwise.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { sql as sqlTag } from 'drizzle-orm';

const DATABASE_URL = process.env.DATABASE_URL;

vi.mock('../src/env.js', () => ({ env: { DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://unused' } }));

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ALICE = randomUUID();
const BOB = randomUUID();
const MALLORY = randomUUID(); // org B
const EXEC = randomUUID(); // private channel, org A
const GENERAL = randomUUID(); // public channel, org A
const B_CHAN = randomUUID(); // org B channel

describe.skipIf(!DATABASE_URL)('banter upload grants (issue #156, real DB)', () => {
  let sql: postgres.Sql;
  let lib: typeof import('../src/lib/upload-grants.js');
  let dbMod: typeof import('../src/db/index.js');

  beforeAll(async () => {
    sql = postgres(DATABASE_URL as string, { max: 2, onnotice: () => {} });
    for (const [org, slug] of [
      [ORG_A, `grants-a-${ORG_A.slice(0, 8)}`],
      [ORG_B, `grants-b-${ORG_B.slice(0, 8)}`],
    ] as const) {
      await sql`INSERT INTO organizations (id, name, slug) VALUES (${org}, ${slug}, ${slug})`;
    }
    for (const [id, org, name] of [
      [ALICE, ORG_A, 'alice'],
      [BOB, ORG_A, 'bob'],
      [MALLORY, ORG_B, 'mallory'],
    ] as const) {
      await sql`INSERT INTO users (id, org_id, email, display_name) VALUES (${id}, ${org}, ${`${name}-${id.slice(0, 8)}@grants.test`}, ${name})`;
    }
    for (const [id, org, name] of [
      [EXEC, ORG_A, 'exec'],
      [GENERAL, ORG_A, 'general'],
      [B_CHAN, ORG_B, 'b-general'],
    ] as const) {
      await sql`INSERT INTO banter_channels (id, org_id, name, slug, created_by) VALUES (${id}, ${org}, ${name}, ${`${name}-${id.slice(0, 8)}`}, ${org === ORG_A ? BOB : MALLORY})`;
    }
    lib = await import('../src/lib/upload-grants.js');
    dbMod = await import('../src/db/index.js');
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`DELETE FROM banter_upload_grants WHERE org_id IN (${ORG_A}, ${ORG_B})`;
    await sql`DELETE FROM banter_message_attachments WHERE uploader_id IN (${ALICE}, ${BOB}, ${MALLORY})`;
    await sql`DELETE FROM banter_messages WHERE channel_id IN (${EXEC}, ${GENERAL}, ${B_CHAN})`;
    await sql`DELETE FROM banter_channels WHERE id IN (${EXEC}, ${GENERAL}, ${B_CHAN})`;
    await sql`DELETE FROM users WHERE id IN (${ALICE}, ${BOB}, ${MALLORY})`;
    await sql`DELETE FROM organizations WHERE id IN (${ORG_A}, ${ORG_B})`;
    await sql.end({ timeout: 5 });
    await dbMod?.connection.end({ timeout: 5 });
  });

  /**
   * Claim the way message.routes does (issue #168): on a transaction that commits
   * on success and rolls back on a rejection.
   */
  async function claim(params: { keys: string[]; orgId: string; userId: string; channelId: string }) {
    const ROLLBACK = new Error('rollback');
    let out: Awaited<ReturnType<typeof lib.claimAttachmentKeys>> | undefined;
    try {
      await dbMod.db.transaction(async (tx) => {
        out = await lib.claimAttachmentKeys(params, tx);
        if (!out.ok) throw ROLLBACK;
      });
    } catch (err) {
      if (err !== ROLLBACK) throw err;
    }
    return out!;
  }

  /** Post a message with one attachment row the way message.routes does after a successful claim. */
  async function attach(channelId: string, authorId: string, key: string) {
    const [m] = await sql<{ id: string }[]>`
      INSERT INTO banter_messages (channel_id, author_id, content) VALUES (${channelId}, ${authorId}, 'file') RETURNING id`;
    await sql`
      INSERT INTO banter_message_attachments (message_id, uploader_id, filename, content_type, size_bytes, storage_key)
      VALUES (${m!.id}, ${authorId}, 'f.pdf', 'application/pdf', 1, ${key})`;
  }

  it('the uploader can attach their own fresh upload once, in their org', async () => {
    const key = `banter/uploads/${randomUUID()}-minutes.pdf`;
    await lib.recordUploadGrant(key, ORG_A, BOB);

    const first = await claim({ keys: [key], orgId: ORG_A, userId: BOB, channelId: EXEC });
    expect(first.ok).toBe(true);
    await attach(EXEC, BOB, key);

    // The grant is consumed: the same key cannot be claimed again for another channel.
    const again = await claim({ keys: [key], orgId: ORG_A, userId: BOB, channelId: GENERAL });
    expect(again).toEqual({ ok: false, rejected: [key] });
  });

  it('refuses the re-attach attack: a key first posted in #exec cannot be attached in #general', async () => {
    const key = `banter/uploads/${randomUUID()}-board-minutes.pdf`;
    await lib.recordUploadGrant(key, ORG_A, BOB);
    expect((await claim({ keys: [key], orgId: ORG_A, userId: BOB, channelId: EXEC })).ok).toBe(true);
    await attach(EXEC, BOB, key);

    // Alice (removed from #exec) tries to re-share the key in #general.
    const res = await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL });
    expect(res).toEqual({ ok: false, rejected: [key] });
    // And the download route's rule pins the key to #exec.
    expect(await lib.originalChannelForKey(key)).toBe(EXEC);
  });

  it('refuses a key across orgs, even with the grant still unconsumed', async () => {
    const key = `banter/uploads/${randomUUID()}-plan.pdf`;
    await lib.recordUploadGrant(key, ORG_A, BOB);
    const res = await claim({ keys: [key], orgId: ORG_B, userId: MALLORY, channelId: B_CHAN });
    expect(res).toEqual({ ok: false, rejected: [key] });
    // Bob's grant was not touched by the failed attempt.
    const left = await sql`SELECT 1 FROM banter_upload_grants WHERE storage_key = ${key}`;
    expect(left).toHaveLength(1);
  });

  it("refuses another user's unposted upload in the same org", async () => {
    const key = `banter/uploads/${randomUUID()}-draft.pdf`;
    await lib.recordUploadGrant(key, ORG_A, BOB);
    const res = await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL });
    expect(res.ok).toBe(false);
  });

  it('allows a legacy key (no grant) only in the channel it was originally attached in', async () => {
    const key = `banter/uploads/${randomUUID()}-legacy.png`;
    await attach(GENERAL, BOB, key); // posted before grants existed
    expect((await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL })).ok).toBe(true);
    expect((await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: EXEC })).ok).toBe(false);
  });

  it('a failed claim gives back the grants it consumed for the other keys', async () => {
    const mine = `banter/uploads/${randomUUID()}-mine.pdf`;
    const stolen = `banter/uploads/${randomUUID()}-stolen.pdf`;
    await lib.recordUploadGrant(mine, ORG_A, ALICE);
    await attach(EXEC, BOB, stolen);
    const res = await claim({ keys: [mine, stolen], orgId: ORG_A, userId: ALICE, channelId: GENERAL });
    expect(res).toEqual({ ok: false, rejected: [stolen] });
    expect(await sql`SELECT 1 FROM banter_upload_grants WHERE storage_key = ${mine}`).toHaveLength(1);
    // So Alice can still post her own file.
    expect((await claim({ keys: [mine], orgId: ORG_A, userId: ALICE, channelId: GENERAL })).ok).toBe(true);
  });

  it('a failure after the message insert rolls back the claim AND the message (issue #168)', async () => {
    const key = `banter/uploads/${randomUUID()}-retry.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const marker = `crash-${randomUUID()}`;
    await expect(
      dbMod.db.transaction(async (tx) => {
        expect((await lib.claimAttachmentKeys({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL }, tx)).ok).toBe(true);
        await tx.execute(sqlTag`INSERT INTO banter_messages (channel_id, author_id, content) VALUES (${GENERAL}, ${ALICE}, ${marker})`);
        // The attachment insert (or the process) dies here.
        throw new Error('connection terminated');
      }),
    ).rejects.toThrow('connection terminated');
    // The grant is back and no orphan text-only message was left behind.
    expect(await sql`SELECT 1 FROM banter_upload_grants WHERE storage_key = ${key}`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM banter_messages WHERE content = ${marker}`).toHaveLength(0);
    // So the client's retry succeeds.
    expect((await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL })).ok).toBe(true);
  });

  it('a claim on a transaction that never commits is not visible to other connections', async () => {
    const key = `banter/uploads/${randomUUID()}-inflight.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    let seenMidway = -1;
    await expect(
      dbMod.db.transaction(async (tx) => {
        await lib.claimAttachmentKeys({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL }, tx);
        // Another connection still sees the grant until commit.
        seenMidway = (await sql`SELECT 1 FROM banter_upload_grants WHERE storage_key = ${key}`).length;
        throw new Error('pod killed');
      }),
    ).rejects.toThrow('pod killed');
    expect(seenMidway).toBe(1);
    expect(await sql`SELECT 1 FROM banter_upload_grants WHERE storage_key = ${key}`).toHaveLength(1);
  });

  it('#499: one post at a time holds the promotion lease, and only it can claim the grant', async () => {
    const key = `banter/uploads/${randomUUID()}-lease.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const first = randomUUID();
    const second = randomUUID();
    expect(await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: first })).toEqual({
      leased: [key],
      busy: [],
      retryAfterSeconds: 0,
    });
    // A concurrent post of the same key is told it is busy (for at most one short lease), and
    // cannot claim the grant either.
    const busy = await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: second });
    expect(busy).toMatchObject({ leased: [], busy: [key] });
    expect(busy.retryAfterSeconds).toBeGreaterThan(0);
    expect(busy.retryAfterSeconds).toBeLessThanOrEqual(lib.MATERIALIZE_LEASE_SECONDS);
    expect((await claim({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL })).ok).toBe(false);
    // Someone else's key is neither leased nor busy for Bob.
    expect(await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: BOB, token: second })).toEqual({
      leased: [],
      busy: [],
      retryAfterSeconds: 0,
    });
    // The holder claims it.
    let out: Awaited<ReturnType<typeof lib.claimAttachmentKeys>> | undefined;
    await dbMod.db.transaction(async (tx) => {
      out = await lib.claimAttachmentKeys({ keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL, leaseToken: first }, tx);
    });
    expect(out).toEqual({ ok: true, claimed: [key] });
  });

  it('#499: a released (failed-post) lease frees the key for the next post at once', async () => {
    const key = `banter/uploads/${randomUUID()}-release.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const first = randomUUID();
    await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: first });
    await lib.releaseGrantLeases([key], first);
    const next = randomUUID();
    expect((await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: next })).leased).toEqual([key]);
    // A stale holder's release does not free the new holder's lease.
    await lib.releaseGrantLeases([key], first);
    expect((await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: first })).busy).toEqual([key]);
  });

  /** Make a lease look as if it was taken `seconds` ago and never renewed. */
  async function ageLease(key: string, seconds: number) {
    await sql`
      UPDATE banter_upload_grants
      SET materialize_lease_until = now() + ${lib.MATERIALIZE_LEASE_SECONDS - seconds}::int * interval '1 second'
      WHERE storage_key = ${key}`;
  }

  it('#506: the holder renews its lease (token-guarded); a renewal by anyone else changes nothing', async () => {
    const key = `banter/uploads/${randomUUID()}-renew.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const holder = randomUUID();
    await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: holder });
    await ageLease(key, 100); // 20 s left
    expect(await lib.renewGrantLeases([key], randomUUID())).toEqual([]);
    expect(await lib.renewGrantLeases([key], holder)).toEqual([key]);
    const [row] = await sql<{ left: number }[]>`
      SELECT EXTRACT(EPOCH FROM (materialize_lease_until - now()))::int AS left
      FROM banter_upload_grants WHERE storage_key = ${key}`;
    expect(row?.left).toBeGreaterThan(lib.MATERIALIZE_LEASE_SECONDS - 5);
  });

  it('#506: a lease taken over after it lapsed is lost: no renewal, and the claim reports it lost', async () => {
    const key = `banter/uploads/${randomUUID()}-lost.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const a = randomUUID();
    const b = randomUUID();
    await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: a });
    await ageLease(key, lib.MATERIALIZE_LEASE_SECONDS + 1); // A stalled past its lease
    expect((await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: b })).leased).toEqual([key]);
    expect(await lib.renewGrantLeases([key], a)).toEqual([]);
    const ROLLBACK = new Error('rollback');
    let out: Awaited<ReturnType<typeof lib.claimAttachmentKeys>> | undefined;
    await dbMod.db
      .transaction(async (tx) => {
        out = await lib.claimAttachmentKeys(
          { keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL, leaseToken: a, leasedKeys: [key] },
          tx,
        );
        throw ROLLBACK;
      })
      .catch((err) => {
        if (err !== ROLLBACK) throw err;
      });
    expect(out).toEqual({ ok: false, lost: [key] });
    // Once B's lease also lapses (B released it, or B's pod died), A's token is still not on the
    // row, so A still cannot claim what it copied.
    await lib.releaseGrantLeases([key], b);
    await dbMod.db
      .transaction(async (tx) => {
        out = await lib.claimAttachmentKeys(
          { keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL, leaseToken: a, leasedKeys: [key] },
          tx,
        );
        throw ROLLBACK;
      })
      .catch((err) => {
        if (err !== ROLLBACK) throw err;
      });
    expect(out).toEqual({ ok: false, lost: [key] });
  });

  it('#506: a holder whose lease lapsed but was taken by nobody still claims its key', async () => {
    const key = `banter/uploads/${randomUUID()}-lapsed.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    const a = randomUUID();
    await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: a });
    await ageLease(key, lib.MATERIALIZE_LEASE_SECONDS + 1);
    let out: Awaited<ReturnType<typeof lib.claimAttachmentKeys>> | undefined;
    await dbMod.db.transaction(async (tx) => {
      out = await lib.claimAttachmentKeys(
        { keys: [key], orgId: ORG_A, userId: ALICE, channelId: GENERAL, leaseToken: a, leasedKeys: [key] },
        tx,
      );
    });
    expect(out).toEqual({ ok: true, claimed: [key] });
  });

  it('#506: a crashed post leaves a short lease, and the busy answer carries the seconds left on it', async () => {
    const key = `banter/uploads/${randomUUID()}-crash.pdf`;
    await lib.recordUploadGrant(key, ORG_A, ALICE);
    await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: randomUUID() });
    await ageLease(key, 30); // the pod died 30 s ago; nothing renews or releases
    const busy = await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: randomUUID() });
    expect(busy.busy).toEqual([key]);
    expect(busy.retryAfterSeconds).toBeGreaterThanOrEqual(lib.MATERIALIZE_LEASE_SECONDS - 32);
    expect(busy.retryAfterSeconds).toBeLessThanOrEqual(lib.MATERIALIZE_LEASE_SECONDS - 29);
    await ageLease(key, lib.MATERIALIZE_LEASE_SECONDS + 1);
    expect((await lib.leaseGrantsForPromotion({ keys: [key], orgId: ORG_A, userId: ALICE, token: randomUUID() })).leased).toEqual([
      key,
    ]);
  });
});
