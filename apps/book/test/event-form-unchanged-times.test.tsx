// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// Editing an event, the form sends start_at and end_at only when the user
// changed them. Its time inputs hold whole minutes, so sending them back
// unchanged would round away any seconds the stored times carry. On the
// bureau calendar that matters: a room booking made through Bureau's API or
// MCP tool can start at, say, 14:00:30, and book-api refuses its organizer
// any change to the time (calendar.service.ts mayChangeEventFields), so a
// title-only edit would be refused as a time change.

const h = vi.hoisted(() => ({
  event: undefined as undefined | Record<string, unknown>,
  update: vi.fn(),
}));

const idle = () => ({ mutateAsync: vi.fn(), isPending: false, isError: false, error: null });

vi.mock('@/hooks/use-calendars', () => ({
  useCalendars: () => ({
    data: {
      data: [
        { id: 'c-bureau', name: 'Bureau Bookings', calendar_type: 'bureau', is_default: false, owner_user_id: 'u-me' },
      ],
    },
    isLoading: false,
  }),
}));
vi.mock('@/hooks/use-events', () => ({
  useEvent: () => ({ data: h.event ? { data: h.event } : undefined, isLoading: false }),
  useCreateEvent: () => idle(),
  useUpdateEvent: () => ({ ...idle(), mutateAsync: h.update }),
}));

import { useAuthStore } from '@/stores/auth.store';
import { EventFormPage } from '@/pages/event-form';

beforeEach(() => {
  useAuthStore.setState({
    user: { id: 'u-me', email: 'me@example.test', display_name: 'Me', avatar_url: null, org_id: 'org', role: 'member' },
    isAuthenticated: true,
    isLoading: false,
  });
  h.event = {
    id: 'e1',
    calendar_id: 'c-bureau',
    title: 'Room booking',
    description: null,
    start_at: '2027-01-05T14:00:30.000Z',
    end_at: '2027-01-05T15:00:30.000Z',
    all_day: false,
    location: 'Bureau room r1',
    recurrence_rule: null,
    visibility: 'busy',
  };
  h.update.mockReset();
  h.update.mockResolvedValue({ data: h.event });
});

afterEach(() => cleanup());

describe('editing an event with times that carry seconds', () => {
  it('leaves the times out of a title-only edit', async () => {
    const { container } = render(<EventFormPage eventId="e1" onNavigate={() => {}} />);
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: 'Planning' } });
    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const payload = h.update.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.title).toBe('Planning');
    expect(payload).not.toHaveProperty('start_at');
    expect(payload).not.toHaveProperty('end_at');
  });

  it('sends a time the user changed', async () => {
    const { container } = render(<EventFormPage eventId="e1" onNavigate={() => {}} />);
    // A day earlier, so it is before the stored end in any time zone.
    fireEvent.change(screen.getByLabelText(/Start/), { target: { value: '2027-01-04T09:00' } });
    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const payload = h.update.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.start_at).toBe(new Date('2027-01-04T09:00').toISOString());
    expect(payload).not.toHaveProperty('end_at');
  });
});
