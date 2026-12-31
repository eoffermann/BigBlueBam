// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';

// The bureau calendar of room bookings is written by Bureau. book-api lets
// only an org admin or owner (or a SuperUser) manage it, add events to it,
// or point a feed at it, so the pages that would do those things leave it
// out for everyone else:
//   - the event form's calendar picker (kept when editing an event already
//     on it);
//   - the connections page's target-calendar picker;
//   - the calendars page's Edit and Delete buttons on its row.
// The calendars page also shows the server's message when a save fails.

const h = vi.hoisted(() => ({
  calendars: [] as Array<Record<string, unknown>>,
  connections: [] as Array<Record<string, unknown>>,
  event: undefined as undefined | Record<string, unknown>,
  updateCalendar: vi.fn(),
}));

const idle = () => ({ mutateAsync: vi.fn(), isPending: false, isError: false, error: null });

vi.mock('@/hooks/use-calendars', () => ({
  useCalendars: () => ({ data: { data: h.calendars }, isLoading: false }),
  useCreateCalendar: () => idle(),
  useUpdateCalendar: () => ({ ...idle(), mutateAsync: h.updateCalendar }),
  useDeleteCalendar: () => idle(),
}));
vi.mock('@/hooks/use-connections', () => ({
  useConnections: () => ({ data: { data: h.connections }, isLoading: false }),
  useCreateIcsConnection: () => idle(),
  useSyncConnection: () => idle(),
  useDeleteConnection: () => idle(),
}));
vi.mock('@/hooks/use-events', () => ({
  useEvent: () => ({ data: h.event ? { data: h.event } : undefined, isLoading: false }),
  useCreateEvent: () => idle(),
  useUpdateEvent: () => idle(),
}));

import { useAuthStore } from '@/stores/auth.store';
import { CalendarsPage } from '@/pages/calendars';
import { ConnectionsPage } from '@/pages/connections';
import { EventFormPage } from '@/pages/event-form';

const ME = 'u-me';

function cal(id: string, name: string, calendar_type: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    organization_id: 'org',
    owner_user_id: ME,
    project_id: null,
    name,
    description: null,
    color: '#3b82f6',
    calendar_type,
    is_default: false,
    timezone: 'UTC',
    created_at: '2027-01-01T00:00:00Z',
    updated_at: '2027-01-01T00:00:00Z',
    ...extra,
  };
}

function signIn(role: string, is_superuser = false) {
  useAuthStore.setState({
    user: { id: ME, email: 'me@example.test', display_name: 'Me', avatar_url: null, org_id: 'org', role, is_superuser },
    isAuthenticated: true,
    isLoading: false,
  });
}

/** The option labels of a select. */
function optionLabels(select: HTMLElement): string[] {
  return within(select)
    .getAllByRole('option')
    .map((o) => o.textContent ?? '');
}

/** The row on the calendars page that shows this calendar name. */
function row(name: string): HTMLElement {
  const heading = screen.getByRole('heading', { name });
  return heading.closest('div.justify-between') as HTMLElement;
}

beforeEach(() => {
  // The bureau row is owned by the signed-in user, as when they booked a
  // room first in the org: owning it grants nothing.
  h.calendars = [
    cal('c-personal', 'My Calendar', 'personal', { is_default: true }),
    cal('c-team', 'Team', 'team'),
    cal('c-bureau', 'Bureau Bookings', 'bureau'),
  ];
  h.connections = [];
  h.event = undefined;
  h.updateCalendar.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('event form calendar picker', () => {
  it('leaves the bureau calendar out for a member creating an event, and offers it to an org admin', () => {
    signIn('member');
    render(<EventFormPage onNavigate={() => {}} />);
    expect(optionLabels(screen.getByLabelText(/Calendar/))).toEqual(['Select a calendar', 'My Calendar', 'Team']);
    cleanup();

    signIn('admin');
    render(<EventFormPage onNavigate={() => {}} />);
    expect(optionLabels(screen.getByLabelText(/Calendar/))).toContain('Bureau Bookings');
  });

  it('keeps the bureau calendar for a member editing the booking they organized', () => {
    signIn('member');
    h.event = {
      id: 'e1',
      calendar_id: 'c-bureau',
      title: 'Room booking',
      description: null,
      start_at: '2027-01-05T14:00:00Z',
      end_at: '2027-01-05T15:00:00Z',
      all_day: false,
      location: null,
      recurrence_rule: null,
      visibility: 'busy',
    };
    render(<EventFormPage eventId="e1" onNavigate={() => {}} />);
    expect(optionLabels(screen.getByLabelText(/Calendar/))).toContain('Bureau Bookings');
  });
});

describe('connections page target picker', () => {
  it('leaves the bureau calendar out for a member and still names it as an existing target, and offers it to an org owner', () => {
    signIn('member');
    h.connections = [
      {
        id: 'k1',
        provider: 'ics',
        name: 'Old feed',
        external_calendar_id: 'calendar.example.org',
        calendar_id: 'c-bureau',
        sync_status: 'active',
        last_sync_at: null,
        last_sync_event_count: 0,
        sync_error: null,
      },
    ];
    render(<ConnectionsPage />);
    expect(optionLabels(screen.getByRole('combobox'))).toEqual(['Auto-select calendar', 'My Calendar', 'Team']);
    expect(screen.getByText('Calendar: Bureau Bookings')).toBeTruthy();
    cleanup();

    signIn('owner');
    render(<ConnectionsPage />);
    expect(optionLabels(screen.getByRole('combobox'))).toContain('Bureau Bookings');
  });
});

describe('calendars page', () => {
  it('shows no Edit or Delete on the bureau row for a member, and shows both to a SuperUser', () => {
    signIn('member');
    render(<CalendarsPage />);
    expect(within(row('Bureau Bookings')).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(row('Bureau Bookings')).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(row('Team')).getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(within(row('Team')).getByRole('button', { name: 'Delete' })).toBeTruthy();
    cleanup();

    signIn('member', true);
    render(<CalendarsPage />);
    expect(within(row('Bureau Bookings')).getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(within(row('Bureau Bookings')).getByRole('button', { name: 'Delete' })).toBeTruthy();
  });

  it("shows the server's message when a save is refused, and keeps the row open to retry or cancel", async () => {
    signIn('member');
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    h.updateCalendar.mockRejectedValue(new Error('Only the calendar owner or an org admin or owner can change this calendar'));
    render(<CalendarsPage />);

    fireEvent.click(within(row('Team')).getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(alert).toHaveBeenCalledWith('Only the calendar owner or an org admin or owner can change this calendar'),
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});
