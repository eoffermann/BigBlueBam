import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** The Banter preference fields the client acts on (GET /v1/me/preferences). */
export interface BanterClientPreferences {
  enter_sends_message: boolean;
  show_typing_indicators: boolean;
  compact_mode: boolean;
}

export const DEFAULT_CLIENT_PREFERENCES: BanterClientPreferences = {
  enter_sends_message: true,
  show_typing_indicators: true,
  compact_mode: false,
};

/** Server values over the defaults; unknown or missing fields keep the default. */
export function resolveClientPreferences(raw: Partial<Record<string, unknown>> | undefined): BanterClientPreferences {
  const out = { ...DEFAULT_CLIENT_PREFERENCES };
  for (const key of Object.keys(out) as (keyof BanterClientPreferences)[]) {
    const v = raw?.[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  return out;
}

/**
 * The user's Banter preferences, shared by the composer, the typing
 * indicator and the message list. The Preferences page saved these but
 * nothing read them before.
 */
export function useClientPreferences(): BanterClientPreferences {
  const { data } = useQuery({
    queryKey: ['preferences'],
    queryFn: () =>
      api.get<{ data: Partial<Record<string, unknown>> }>('/me/preferences').then((r) => r.data),
    staleTime: 60_000,
  });
  return resolveClientPreferences(data);
}

/**
 * Whether a key press in the composer should send. With enter_sends_message
 * on, Enter sends and Shift+Enter adds a newline; with it off, Ctrl/Cmd+Enter
 * sends and Enter adds a newline.
 */
export function isSendKey(
  e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
  enterSends: boolean,
): boolean {
  if (e.key !== 'Enter') return false;
  return enterSends ? !e.shiftKey : e.ctrlKey || e.metaKey;
}
