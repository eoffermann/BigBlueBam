// #449: every response that returns an organization row or its settings goes
// through publicOrgView / redactOrgSettings (see ./org-row-redaction.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findUnredactedOrgSends, findUnredactedOrgSendsInSource, isRouteFile } from './org-row-redaction.mjs';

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

test('the scan flags a handler that returns the org row instead of sending it (#460)', () => {
  const src = [
    'async function a() {',
    '  const org = await orgService.getOrganizationCached(fastify.redis, id);',
    '  return { data: org };',
    '}',
    'async function b() {',
    '  const org = await orgService.getOrganization(id);',
    '  return { data: { ...org } };',
    '}',
    'async function c() {',
    '  const [row] = await db.select().from(organizations).where(x).limit(1);',
    '  return {',
    '    id: row.id,',
    '    settings: row.settings,',
    '  };',
    '}',
    'async function d() {',
    '  const updated = await orgService.updateOrganization(id, data);',
    '  return updated;',
    '}',
    'async function e() {',
    '  const org = await orgService.getOrganization(id);',
    '  return { ...org };',
    '}',
  ].join('\n');
  assert.deepEqual(
    findUnredactedOrgSendsInSource(src).map((f) => f.line),
    [3, 7, 11, 18, 22],
  );
});

test('the return scan accepts redacted returns, scalar reads and returned sends, and skips non-route files', () => {
  const src = [
    'async function a(reply) {',
    '  const org = await orgService.getOrganizationCached(fastify.redis, id);',
    '  if (!org) return reply.status(404).send({ error: { code: 1 } });',
    '  if (x) return reply.send({ data: publicOrgView(org) });',
    '  if (y) return { name: org.name, id: org?.id, settings: redactOrgSettings(org.settings) };',
    '  return { data: { ...publicOrgView(org), member_count: 1 } };',
    '}',
  ].join('\n');
  assert.deepEqual(findUnredactedOrgSendsInSource(src), []);
  // A service function returning the row is its job; the redaction happens at
  // the route that serializes it.
  const service = [
    'export async function getOrganization(id) {',
    '  const [org] = await db.select().from(organizations).where(x).limit(1);',
    '  return org ?? null;',
    '}',
  ].join('\n');
  assert.deepEqual(findUnredactedOrgSendsInSource(service, { returns: false }), []);
  assert.equal(findUnredactedOrgSendsInSource(service).length, 1);
  // The repo scan applies the return check to route modules only.
  assert.ok(isRouteFile('apps/api/src/routes/org.routes.ts'));
  assert.ok(isRouteFile('apps/bolt-api/src/routes/rules.ts'));
  assert.ok(!isRouteFile('apps/api/src/services/org.service.ts'));
});
