import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// Periods are shared by the whole org, so only an org admin or owner can
// create, edit, activate, complete or delete one (docs/apps/bearing/help.md).
// The Periods page hides those controls from everyone else and says why.

const period = {
  id: 'p1',
  name: 'Q1 2027',
  type: 'quarter',
  start_date: '2027-01-01',
  end_date: '2027-03-31',
  status: 'planning',
  goal_count: 0,
};

const { state, mutation } = vi.hoisted(() => ({
  state: { periods: [] as unknown[], user: null as unknown },
  mutation: () => ({ mutate: () => {}, mutateAsync: async () => {}, isPending: false }),
}));

vi.mock('../src/hooks/usePeriods', () => ({
  usePeriods: () => ({ data: { data: state.periods }, isLoading: false }),
  useCreatePeriod: mutation,
  useUpdatePeriod: mutation,
  useDeletePeriod: mutation,
  useActivatePeriod: mutation,
  useCompletePeriod: mutation,
}));
vi.mock('../src/stores/auth.store', () => ({
  useAuthStore: (selector?: (s: { user: unknown }) => unknown) => {
    const s = { user: state.user };
    return selector ? selector(s) : s;
  },
}));

import { PeriodListPage } from '../src/pages/PeriodListPage';

function asRole(role: string) {
  state.user = { id: 'u1', role, is_superuser: false };
}

describe('Periods page controls follow the org role', () => {
  beforeEach(() => {
    state.periods = [period];
  });

  for (const role of ['member', 'viewer', 'guest']) {
    it(`an org ${role} sees no New Period button and is told why`, () => {
      asRole(role);
      render(<PeriodListPage onNavigate={() => {}} />);
      expect(screen.queryByRole('button', { name: /new period/i })).not.toBeInTheDocument();
      expect(screen.getByText(/only an org admin or owner can create or change periods/i)).toBeInTheDocument();
    });
  }

  it('an org member with no periods yet sees no Create Period button', () => {
    asRole('member');
    state.periods = [];
    render(<PeriodListPage onNavigate={() => {}} />);
    expect(screen.queryByRole('button', { name: /create period/i })).not.toBeInTheDocument();
  });

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} sees the New Period button`, () => {
      asRole(role);
      render(<PeriodListPage onNavigate={() => {}} />);
      expect(screen.getByRole('button', { name: /new period/i })).toBeInTheDocument();
      expect(screen.queryByText(/only an org admin or owner/i)).not.toBeInTheDocument();
    });
  }

  it('a SuperUser sees the New Period button', () => {
    state.user = { id: 'u1', role: 'member', is_superuser: true };
    render(<PeriodListPage onNavigate={() => {}} />);
    expect(screen.getByRole('button', { name: /new period/i })).toBeInTheDocument();
  });
});
