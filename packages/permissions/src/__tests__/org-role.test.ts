import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { hasOrgRole, isOrgAdminOrOwner, orgRoleRank, requireOrgRole, type OrgRole } from '../index.js';

describe('hasOrgRole', () => {
  it('ranks guest < viewer < member < admin < owner', () => {
    expect(orgRoleRank('guest')).toBeLessThan(orgRoleRank('viewer'));
    expect(orgRoleRank('viewer')).toBeLessThan(orgRoleRank('member'));
    expect(orgRoleRank('member')).toBeLessThan(orgRoleRank('admin'));
    expect(orgRoleRank('admin')).toBeLessThan(orgRoleRank('owner'));
  });

  it('compares the caller role against the minimum', () => {
    expect(hasOrgRole({ role: 'admin' }, 'admin')).toBe(true);
    expect(hasOrgRole({ role: 'owner' }, 'admin')).toBe(true);
    expect(hasOrgRole({ role: 'member' }, 'admin')).toBe(false);
    expect(hasOrgRole({ role: 'viewer' }, 'member')).toBe(false);
    expect(hasOrgRole({ role: 'member' }, 'member')).toBe(true);
    expect(hasOrgRole({ role: 'admin' }, 'owner')).toBe(false);
  });

  it('lets a SuperUser through every gate', () => {
    expect(hasOrgRole({ role: 'guest', is_superuser: true }, 'owner')).toBe(true);
  });

  it('refuses an unknown or missing role and a missing user', () => {
    expect(hasOrgRole({ role: 'superadmin' }, 'guest')).toBe(false);
    expect(hasOrgRole({ role: null }, 'guest')).toBe(false);
    expect(hasOrgRole(null, 'guest')).toBe(false);
    expect(isOrgAdminOrOwner(undefined)).toBe(false);
  });
});

describe('requireOrgRole', () => {
  async function build(minRole: OrgRole, user: Record<string, unknown> | null) {
    const app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = user;
    });
    app.get('/x', { preHandler: [requireOrgRole(minRole)] }, async () => ({ ok: true }));
    await app.ready();
    return app;
  }

  it('answers 401 without a user', async () => {
    const app = await build('admin', null);
    const res = await app.inject({ method: 'GET', url: '/x' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('answers 403 when the role is too low', async () => {
    const app = await build('admin', { role: 'member', is_superuser: false });
    const res = await app.inject({ method: 'GET', url: '/x' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(res.json().error.details[0].required_role).toBe('admin');
    await app.close();
  });

  it('lets the required role through', async () => {
    const app = await build('admin', { role: 'owner', is_superuser: false });
    const res = await app.inject({ method: 'GET', url: '/x' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
