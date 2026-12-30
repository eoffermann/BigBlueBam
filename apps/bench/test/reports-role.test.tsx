// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// Creating, sending and deleting scheduled reports needs an org admin or
// owner (docs/apps/bench/help.md). The Reports page shows those controls
// only to them and tells everyone else why.

const { state } = vi.hoisted(() => ({
  state: {
    user: null as unknown,
    reports: [
      {
        id: 'r1',
        name: 'Weekly revenue',
        cron_expression: '0 9 * * 1',
        cron_timezone: 'UTC',
        export_format: 'pdf',
        delivery_method: 'email',
        enabled: true,
        last_sent_at: null,
        last_delivery_status: null,
        last_delivery_error: null,
      },
    ],
  },
}));

vi.mock('@/hooks/use-reports', () => ({
  useReports: () => ({ data: { data: state.reports }, isLoading: false }),
  useCreateReport: () => ({ mutate: () => {}, mutateAsync: async () => {}, isPending: false }),
  useDeleteReport: () => ({ mutate: () => {}, mutateAsync: async () => {}, isPending: false }),
  useSendReportNow: () => ({ mutate: () => {}, mutateAsync: async () => {}, isPending: false }),
}));
vi.mock('@/hooks/use-dashboards', () => ({ useDashboards: () => ({ data: { data: [] }, isLoading: false }) }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector?: (s: { user: unknown }) => unknown) => {
    const s = { user: state.user };
    return selector ? selector(s) : s;
  },
}));

import { ReportsPage } from '../src/pages/reports';

afterEach(() => cleanup());

describe('Reports page controls follow the org role', () => {
  for (const role of ['member', 'viewer', 'guest']) {
    it(`an org ${role} sees no New Report, Send now or Delete, and is told why`, () => {
      state.user = { id: 'u1', role, is_superuser: false };
      render(<ReportsPage onNavigate={() => {}} />);
      expect(screen.queryByRole('button', { name: /new report/i })).toBeNull();
      expect(screen.queryByTitle('Send now')).toBeNull();
      expect(screen.queryByTitle('Delete')).toBeNull();
      expect(screen.getByText(/only an org admin or owner can create, send or delete scheduled reports/i)).toBeTruthy();
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} sees New Report, Send now and Delete`, () => {
      state.user = { id: 'u1', role, is_superuser: false };
      render(<ReportsPage onNavigate={() => {}} />);
      expect(screen.getByRole('button', { name: /new report/i })).toBeTruthy();
      expect(screen.getByTitle('Send now')).toBeTruthy();
      expect(screen.getByTitle('Delete')).toBeTruthy();
      expect(screen.queryByText(/only an org admin or owner/i)).toBeNull();
    });
  }
});
