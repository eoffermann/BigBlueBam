// #449: every response that returns an organization row or its settings goes
// through publicOrgView / redactOrgSettings (see ./org-row-redaction.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findUnredactedOrgSends, findUnredactedOrgSendsInSource } from './org-row-redaction.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('no route under apps/*/src sends an organization row or its settings unredacted', () => {
  assert.deepEqual(findUnredactedOrgSends(ROOT), []);
});

test('the scan flags the #449 shapes: spread, bare value, nested row and .settings', () => {
  const src = [
    'async function h(reply) {',
    '  const org = await orgService.getOrganizationCached(fastify.redis, id);',
    '  return reply.send({ data: { ...org, member_count: 1 } });',
    '}',
    'async function p(reply) {',
    '  let updated;',
    '  updated = await orgService.updateOrganization(id, data);',
    '  return reply.send({ data: updated });',
    '}',
    'async function l(reply) {',
    '  const rows = await db.select({ org: organizations, n: sql`1` }).from(organizations);',
    '  return reply.send({ data: rows.map((r) => ({ ...r.org })) });',
    '}',
    'async function d(reply) {',
    '  const [row] = await db.select().from(organizations).where(x).limit(1);',
    '  return reply.send({ id: row.id, settings: row.settings });',
    '}',
  ].join('\n');
  assert.deepEqual(
    findUnredactedOrgSendsInSource(src).map((f) => f.line),
    [3, 8, 12, 16],
  );
});

test('the scan accepts redacted sends and scalar column reads', () => {
  const src = [
    'async function h(reply) {',
    '  const org = await orgService.getOrganizationCached(fastify.redis, id);',
    '  reply.send({ data: { ...publicOrgView(org), member_count: 1 } });',
    '  reply.send({ name: org?.name, id: org!.id, settings: redactOrgSettings(org.settings) });',
    '  const rows = await db.select({ org: organizations }).from(organizations);',
    '  reply.send({ data: rows.map((r) => ({ ...publicOrgView(r.org), slug: r.org.slug })) });',
    '}',
  ].join('\n');
  assert.deepEqual(findUnredactedOrgSendsInSource(src), []);
});
