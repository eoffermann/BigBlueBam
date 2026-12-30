import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// banter-api serves org calling settings only to org owners, org admins and
// SuperUsers, on top of the banter.admin_setting.* permission. The settings
// screen gates on the same rule: a member who holds the permission through
// a custom group sees the access panel (and the page never asks the API),
// while an admin sees the form.

const h = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  can: true,
  get: vi.fn(async () => ({ data: {} })),
}));

vi.mock('@bigbluebam/ui/use-can', () => ({ useCan: () => h.can }));
vi.mock('../src/stores/auth.store', () => ({
  useAuthStore: (selector: (s: { user: unknown }) => unknown) => selector({ user: h.user }),
}));
vi.mock('../src/lib/api', () => {
  class ApiError extends Error {
    status = 0;
  }
  return { api: { get: h.get, patch: vi.fn() }, ApiError };
});

import { AdminCallingSettingsPage } from '../src/pages/admin-calling-settings';
import { isOrgAdminOrOwner } from '../src/lib/org-role';

function user(role: string, isSuperuser = false) {
  return { id: 'u1', role, is_superuser: isSuperuser };
}

describe('Banter calling settings gate', () => {
  beforeEach(() => {
    h.get.mockClear();
    h.can = true;
  });

  it('a member with the permission sees the access panel and the API is not asked', async () => {
    h.user = user('member');
    render(<AdminCallingSettingsPage onNavigate={() => {}} />);
    expect(await screen.findByText('Org admin access required')).toBeTruthy();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('an org admin with the permission loads the settings', async () => {
    h.user = user('admin');
    render(<AdminCallingSettingsPage onNavigate={() => {}} />);
    await waitFor(() => expect(h.get).toHaveBeenCalledWith('/admin/settings'));
    expect(screen.queryByText('Org admin access required')).toBeNull();
  });

  it('isOrgAdminOrOwner admits owners, admins and SuperUsers only', () => {
    expect(isOrgAdminOrOwner(user('owner'))).toBe(true);
    expect(isOrgAdminOrOwner(user('admin'))).toBe(true);
    expect(isOrgAdminOrOwner(user('member', true))).toBe(true);
    for (const role of ['member', 'viewer', 'guest']) {
      expect(isOrgAdminOrOwner(user(role))).toBe(false);
    }
    expect(isOrgAdminOrOwner(null)).toBe(false);
  });
});
