// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// book-api refuses some event writes with a message meant for the user.
// On the bureau calendar of room bookings the organizer may not cancel in
// Book, nor change the booking's time ("Room bookings are managed in
// Bureau..."). The page that sent the write catches the refusal, stays
// where it is, and shows the server's message:
//   - the event page's Cancel button;
//   - the event form's save.

const BUREAU_REFUSAL = 'Room bookings are managed in Bureau. Change or cancel the booking there.';
const BUREAU_TIME_REFUSAL =
  "Room bookings are managed in Bureau. Change the booking's time there; here you can change its title, description and location.";

const h = vi.hoisted(() => ({
  event: undefined as undefined | Record<string, unknown>,
  remove: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/hooks/use-calendars', () => ({
  useCalendars: () => ({
    data: {
      data: [
        { id: 'c-bureau', name: 'Bureau Bookings', calendar_type: 'bureau', is_default: false, owner_user_id: 'u-other' },
      ],
    },
    isLoading: false,
  }),
}));
vi.mock('@/hooks/use-events', async () => {
  const { useState } = await import('react');
  // A mutation whose error state follows its last call, as TanStack Query's does.
  function useFakeMutation(fn: (...args: unknown[]) => Promise<unknown>) {
    const [error, setError] = useState<unknown>(null);
    return {
      mutateAsync: async (...args: unknown[]) => {
        try {
          const out = await fn(...args);
          setError(null);
          return out;
        } catch (e) {
          setError(e);
          throw e;
        }
      },
      mutate: () => {},
      isPending: false,
      isError: error !== null,
      error,
    };
  }
  return {
    useEvent: () => ({ data: h.event ? { data: h.event } : undefined, isLoading: false }),
    useCreateEvent: () => useFakeMutation(async () => ({})),
    useUpdateEvent: () => useFakeMutation((...a) => h.update(...a)),
    useDeleteEvent: () => useFakeMutation((...a) => h.remove(...a)),
    useRsvpEvent: () => useFakeMutation(async () => ({})),
  };
});

import { ApiError } from '@/lib/api';
import { useAuthStore } from '@/stores/auth.store';
import { EventDetailPage } from '@/pages/event-detail';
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
    title: 'Lagoon Room: Rescue Planning',
    description: null,
    status: 'confirmed',
    start_at: '2027-01-05T14:00:00.000Z',
    end_at: '2027-01-05T15:00:00.000Z',
    timezone: 'UTC',
    all_day: false,
    location: 'Bureau room r1',
    meeting_url: null,
    recurrence_rule: null,
    visibility: 'busy',
    attendees: [],
  };
  h.remove.mockReset();
  h.update.mockReset();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the event page Cancel button', () => {
  it("shows Book's refusal and stays on the page", async () => {
    h.remove.mockRejectedValue(new ApiError(403, 'FORBIDDEN', BUREAU_REFUSAL));
    const onNavigate = vi.fn();
    render(<EventDetailPage eventId="e1" onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));

    expect((await screen.findByRole('alert')).textContent).toContain(BUREAU_REFUSAL);
    expect(h.remove).toHaveBeenCalledWith('e1');
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('goes back to the calendar once the event is cancelled', async () => {
    h.remove.mockResolvedValue({});
    const onNavigate = vi.fn();
    render(<EventDetailPage eventId="e1" onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));

    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the event form save', () => {
  it("shows Book's refusal and stays on the form", async () => {
    h.update.mockRejectedValue(new ApiError(403, 'FORBIDDEN', BUREAU_TIME_REFUSAL));
    const onNavigate = vi.fn();
    const { container } = render(<EventFormPage eventId="e1" onNavigate={onNavigate} />);

    // A day earlier, so it is before the stored end in any time zone.
    fireEvent.change(screen.getByLabelText(/Start/), { target: { value: '2027-01-04T09:00' } });
    fireEvent.submit(container.querySelector('form')!);

    expect(await screen.findByText(BUREAU_TIME_REFUSAL)).toBeTruthy();
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
