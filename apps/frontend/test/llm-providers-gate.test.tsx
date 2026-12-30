import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// The API lets only org owners, org admins and SuperUsers add, change or
// delete an LLM provider, on top of bam.llm_provider.create. The AI
// Providers screen gates its controls on the same rule, so a member who
// holds the permission through a custom group is not shown buttons the API
// would refuse.

const h = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));

vi.mock('@bigbluebam/ui/use-can', () => ({ useCan: () => true }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: () => ({ user: h.user }),
}));
vi.mock('@/hooks/use-llm-providers', () => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
  return {
    useLlmProviders: () => ({ data: { data: [] }, isLoading: false }),
    useCreateProvider: mutation,
    useUpdateProvider: mutation,
    useDeleteProvider: mutation,
    useTestProvider: mutation,
  };
});
vi.mock('@/hooks/use-projects', () => ({
  useProjects: () => ({ data: { data: [] } }),
}));

import { SettingsLlmProviders } from '../src/pages/settings-llm-providers';

function renderAs(role: string, isSuperuser = false) {
  h.user = { id: 'u1', role, is_superuser: isSuperuser };
  return render(<SettingsLlmProviders />);
}

describe('AI Providers controls follow the API role rule', () => {
  it('a member with the permission sees no Add Provider button', () => {
    renderAs('member');
    expect(screen.queryByText('Add Provider')).toBeNull();
  });

  it('an org admin with the permission sees Add Provider', () => {
    renderAs('admin');
    expect(screen.getByText('Add Provider')).toBeTruthy();
  });

  it('an org owner and a SuperUser see Add Provider', () => {
    const { unmount } = renderAs('owner');
    expect(screen.getByText('Add Provider')).toBeTruthy();
    unmount();
    renderAs('member', true);
    expect(screen.getByText('Add Provider')).toBeTruthy();
  });
});
