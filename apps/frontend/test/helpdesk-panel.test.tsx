import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

// The task drawer's Helpdesk tab reads the ticket through the Bam helpdesk
// proxy, which only helpdesk agents of the org may use. A 403 shows the
// API's explanation; any other failure shows the generic error.

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return { ApiError: actual.ApiError, api: { get, post: vi.fn() } };
});

import { HELPDESK_AGENT_REQUIRED_MESSAGE } from '@bigbluebam/shared';
import { ApiError } from '../src/lib/api';
import { HelpdeskPanel } from '../src/components/tasks/helpdesk-panel';

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const TICKET = '29292929-2929-4292-8292-292929292929';

beforeEach(() => {
  get.mockReset();
});

describe('HelpdeskPanel', () => {
  it('shows the helpdesk agent message when the proxy refuses the viewer', async () => {
    get.mockRejectedValue(
      new ApiError(403, 'FORBIDDEN', HELPDESK_AGENT_REQUIRED_MESSAGE),
    );
    render(<HelpdeskPanel ticketId={TICKET} />, { wrapper });
    expect(await screen.findByText(HELPDESK_AGENT_REQUIRED_MESSAGE)).toBeTruthy();
  });

  it('shows the generic error for other failures', async () => {
    get.mockRejectedValue(new ApiError(502, 'UPSTREAM_ERROR', 'Failed to reach helpdesk API'));
    render(<HelpdeskPanel ticketId={TICKET} />, { wrapper });
    expect(await screen.findByText('Failed to load ticket details.')).toBeTruthy();
  });

  it('shows the ticket for a helpdesk agent', async () => {
    get.mockResolvedValue({
      data: {
        id: TICKET,
        ticket_number: 42,
        subject: 'Printer jam',
        status: 'open',
        priority: 'medium',
        client_name: 'Mary Ann',
        client_email: 'maryann@example.com',
        category: null,
        created_at: new Date().toISOString(),
        resolved_at: null,
        messages: [],
      },
    });
    render(<HelpdeskPanel ticketId={TICKET} />, { wrapper });
    expect(await screen.findByText('#42')).toBeTruthy();
  });
});
