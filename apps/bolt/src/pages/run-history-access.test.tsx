import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ApiError } from '@/lib/api';
import { useAuthStore } from '@/stores/auth.store';

// Viewers and guests cannot see run history or create automations, and
// bolt-api refuses them. The SPA hides those entry points for them and,
// when the server refuses a run-history request, says why instead of
// showing an empty table.

const orgExecutionsResult: { current: Record<string, unknown> } = { current: {} };
const executionsResult: { current: Record<string, unknown> } = { current: {} };

vi.mock('@/hooks/use-executions', () => ({
  useOrgExecutions: () => orgExecutionsResult.current,
  useExecutions: () => executionsResult.current,
}));

vi.mock('@/hooks/use-automations', () => ({
  useAutomation: () => ({ data: { data: { name: 'Someone else’s automation' } } }),
}));

vi.mock('@/hooks/use-projects', () => ({
  useProjects: () => ({ projects: [] }),
}));

vi.mock('@bigbluebam/ui/sidebar-footer', () => ({
  SidebarPlatformFooter: () => null,
}));

import { ExecutionLogPage } from './execution-log';
import { AutomationExecutionsPage } from './automation-executions';
import { BoltSidebar } from '@/components/layout/bolt-sidebar';

function signInAs(role: string) {
  useAuthStore.setState({
    user: {
      id: 'u1',
      email: 'u1@example.test',
      display_name: 'U1',
      avatar_url: null,
      org_id: 'o1',
      role,
      is_superuser: false,
    },
    isAuthenticated: true,
    isLoading: false,
  });
}

const forbidden = new ApiError(
  403,
  'FORBIDDEN',
  'Viewers and guests cannot see automation run history.',
);

beforeEach(() => {
  orgExecutionsResult.current = { data: undefined, isLoading: false, error: null };
  executionsResult.current = { data: undefined, isLoading: false, error: null };
});

describe('run history entry points', () => {
  for (const role of ['viewer', 'guest']) {
    it(`the sidebar hides Executions from a ${role}`, () => {
      signInAs(role);
      render(<BoltSidebar onNavigate={() => {}} activePage="home" />);
      expect(screen.queryByText('Executions')).toBeNull();
      expect(screen.getByText('Automations')).toBeInTheDocument();
    });
  }

  it('the sidebar shows Executions to a member', () => {
    signInAs('member');
    render(<BoltSidebar onNavigate={() => {}} activePage="home" />);
    expect(screen.getByText('Executions')).toBeInTheDocument();
  });
});

describe('a refused run-history request is explained', () => {
  it('the Execution Log shows the server message on a 403', () => {
    orgExecutionsResult.current = { data: undefined, isLoading: false, error: forbidden };
    render(<ExecutionLogPage onNavigate={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Viewers and guests cannot see automation run history.',
    );
    expect(screen.queryByText('No executions found')).toBeNull();
  });

  it("an automation's run list shows the server message on a 403", () => {
    executionsResult.current = {
      data: undefined,
      isLoading: false,
      error: new ApiError(
        403,
        'FORBIDDEN',
        "Only the automation's owner, the person it runs as, or an org admin can see its run history.",
      ),
    };
    render(<AutomationExecutionsPage automationId="a1" onNavigate={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent("Only the automation's owner");
    expect(screen.queryByText('No executions yet')).toBeNull();
  });

  it('the Execution Log describes whose runs it lists', () => {
    orgExecutionsResult.current = {
      data: { data: [], meta: { next_cursor: null, has_more: false } },
      isLoading: false,
      error: null,
    };
    render(<ExecutionLogPage onNavigate={() => {}} />);
    expect(screen.getByText(/Runs of the automations you own or that run as you/)).toBeInTheDocument();
    expect(screen.queryByText(/across your organization/)).toBeNull();
  });
});
