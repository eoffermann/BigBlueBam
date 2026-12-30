import { describe, expect, it, vi } from 'vitest';
import { evaluateBinAssetAccess } from './bin-asset-access.js';

const ORG = 'org-1';
const base = { org_id: ORG, project_id: null as string | null, created_by: 'owner', visibility: 'organization' };
const member = { id: 'member', org_id: ORG, role: 'member' };
const admin = { id: 'admin', org_id: ORG, role: 'admin' };

describe('evaluateBinAssetAccess', () => {
  it('lets any org member see an organization asset', async () => {
    expect(await evaluateBinAssetAccess(base, member, () => false)).toEqual({ allowed: true, reason: 'ok' });
  });

  it('hides an asset of another org as not found', async () => {
    const r = await evaluateBinAssetAccess(base, { ...admin, org_id: 'org-2' }, () => true);
    expect(r).toEqual({ allowed: false, reason: 'not_found' });
  });

  it('shows a private asset to its creator only, admins included', async () => {
    const priv = { ...base, visibility: 'private' };
    expect((await evaluateBinAssetAccess(priv, { ...member, id: 'owner' }, () => false)).allowed).toBe(true);
    expect(await evaluateBinAssetAccess(priv, member, () => true)).toEqual({
      allowed: false,
      reason: 'bin_private_not_owner',
    });
    expect((await evaluateBinAssetAccess(priv, admin, () => true)).allowed).toBe(false);
  });

  it('shows a project asset to project members and org admins', async () => {
    const proj = { ...base, visibility: 'project', project_id: 'p1' };
    const lookup = vi.fn(async (id: string) => id === 'p1');
    expect((await evaluateBinAssetAccess(proj, member, lookup)).allowed).toBe(true);
    expect(lookup).toHaveBeenCalledWith('p1');
    expect(await evaluateBinAssetAccess(proj, member, () => false)).toEqual({
      allowed: false,
      reason: 'not_project_member',
    });
    const noLookup = vi.fn(() => false);
    expect((await evaluateBinAssetAccess(proj, admin, noLookup)).allowed).toBe(true);
    expect(noLookup).not.toHaveBeenCalled();
  });
});
