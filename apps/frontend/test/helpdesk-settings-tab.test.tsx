import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

// Settings > Helpdesk shows the form only when the org's settings were
// loaded. A refusal shows the owners/admins message; any other failed load
// shows an error, so Save can never write client defaults over the org's
// stored settings.

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path === '/projects') return { data: [{ id: 'p1', name: 'Support' }] };
      return { data: [] };
    }),
  },
}));

import { HelpdeskSettingsTab, HELPDESK_ADMIN_ONLY_MESSAGE } from '../src/components/settings/helpdesk-settings-tab';

const mockFetch = vi.fn();

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function patchCalls() {
  return mockFetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
}

describe('HelpdeskSettingsTab', () => {
  it('shows the owners/admins message and no form when the settings read is refused', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(403, { error: { code: 'FORBIDDEN', message: 'Forbidden', details: [] } }),
    );
    render(<HelpdeskSettingsTab />, { wrapper });
    expect(await screen.findByText(HELPDESK_ADMIN_ONLY_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText('Require email verification for helpdesk signups')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Settings' })).not.toBeInTheDocument();
  });

  it('shows an error with Retry, and no Save, when the settings read fails', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        error: { code: 'ORG_REQUIRED', message: 'Name the organization', details: [] },
      }),
    );
    render(<HelpdeskSettingsTab />, { wrapper });
    expect(await screen.findByText('Name the organization')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Settings' })).not.toBeInTheDocument();
    expect(patchCalls()).toHaveLength(0);
  });

  it('shows an error when the settings service cannot be reached', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('network down'));
    render(<HelpdeskSettingsTab />, { wrapper });
    expect(await screen.findByText('Could not load helpdesk settings.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Settings' })).not.toBeInTheDocument();
  });

  it('loads the stored settings into the form and saves them back', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        data: {
          require_email_verification: true,
          allowed_email_domains: ['acme.example'],
          default_project_id: null,
          default_phase_id: null,
          welcome_message: 'Hello',
          categories: ['Billing'],
          notify_on_status_change: false,
          notify_on_agent_reply: true,
        },
      }),
    );
    render(<HelpdeskSettingsTab />, { wrapper });
    const domains = (await screen.findByLabelText('Allowed email domains')) as HTMLInputElement;
    expect(domains.value).toBe('acme.example');
    expect((screen.getByLabelText('Welcome message') as HTMLTextAreaElement).value).toBe('Hello');
    expect((screen.getByLabelText('Ticket categories') as HTMLTextAreaElement).value).toBe('Billing');

    // The PATCH, then the settings re-read after a successful save.
    mockFetch.mockResolvedValue(jsonResponse(200, { data: {} }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    const body = JSON.parse(String((patchCalls()[0]![1] as RequestInit).body));
    expect(body).toMatchObject({
      require_email_verification: true,
      allowed_email_domains: ['acme.example'],
      categories: ['Billing'],
      notify_on_status_change: false,
    });
  });

  it('shows the field details of a refused save', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: { default_project_id: null } }));
    render(<HelpdeskSettingsTab />, { wrapper });
    await screen.findByRole('button', { name: 'Save Settings' });

    mockFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid helpdesk settings',
          details: [{ field: 'default_project_id', issue: 'not a project in this organization' }],
        },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(
      await screen.findByText(
        'Invalid helpdesk settings (default_project_id: not a project in this organization)',
      ),
    ).toBeInTheDocument();
  });
});
