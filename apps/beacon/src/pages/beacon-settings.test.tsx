// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// The Project policy editor is editable only for the people PUT /policies
// accepts a Project-scope save from: org admins/owners, SuperUsers and
// admins of the selected project. Plain members see it read-only instead of
// filling the form and getting a 403 on save.

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const auth = vi.hoisted(() => ({
  user: null as null | { id: string; org_id: string; role: string; is_superuser: boolean },
}));

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: () => ({ user: auth.user }),
}));
vi.mock('@/hooks/use-policies', () => ({
  useEffectivePolicy: () => ({
    data: { min_days: 7, max_days: 365, default_days: 90, grace_days: 14 },
    isLoading: false,
  }),
  useUpdatePolicy: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/lib/bbb-api', () => ({ bbbGet: vi.fn(async () => ({ data: [] })) }));

import { PolicyEditor, canEditPolicyScope } from './beacon-settings';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  auth.user = null;
});

function Icon() {
  return null;
}

function renderProjectEditor(role: string, projectRole: string | null) {
  auth.user = { id: 'u1', org_id: 'o1', role, is_superuser: false };
  act(() => {
    root.render(
      <PolicyEditor scope="Project" title="Rescue Ops" icon={Icon} projectId="p1" projectRole={projectRole} />,
    );
  });
}

function inputs(): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('input'));
}

describe('Project policy editor', () => {
  it('is read-only for a plain member of the project', () => {
    renderProjectEditor('member', 'member');
    expect(inputs().length).toBeGreaterThan(0);
    inputs().forEach((i) => expect(i.disabled).toBe(true));
    expect(container.textContent).toContain('Read-only');
  });

  it('is editable for an admin of the project', () => {
    renderProjectEditor('member', 'admin');
    inputs().forEach((i) => expect(i.disabled).toBe(false));
    expect(container.textContent).not.toContain('Read-only');
  });

  it('is editable for an org admin', () => {
    renderProjectEditor('admin', null);
    inputs().forEach((i) => expect(i.disabled).toBe(false));
  });
});

describe('canEditPolicyScope', () => {
  const member = { role: 'member', is_superuser: false };
  const orgAdmin = { role: 'owner', is_superuser: false };
  const superuser = { role: 'member', is_superuser: true };

  it('matches the PUT /policies rules', () => {
    expect(canEditPolicyScope('System', orgAdmin)).toBe(false);
    expect(canEditPolicyScope('System', superuser)).toBe(true);
    expect(canEditPolicyScope('Organization', member)).toBe(false);
    expect(canEditPolicyScope('Organization', orgAdmin)).toBe(true);
    expect(canEditPolicyScope('Project', member, 'member')).toBe(false);
    expect(canEditPolicyScope('Project', member, 'admin')).toBe(true);
    expect(canEditPolicyScope('Project', orgAdmin, null)).toBe(true);
    expect(canEditPolicyScope('Project', null, 'admin')).toBe(false);
  });
});
