import { create } from 'zustand';
import { fetchSessionAttempt, loadSession } from '@bigbluebam/ui/session';

export interface BoltUser {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  org_id: string;
  role: string;
  is_superuser?: boolean;
}

interface AuthState {
  user: BoltUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;

  /** Verify session by calling Bam's auth check endpoint (shared session). */
  fetchMe: () => Promise<void>;
}

/** In-flight promise so concurrent callers share one request. */
let _fetchMePromise: Promise<void> | null = null;

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,

  fetchMe: async () => {
    // If already authenticated, skip re-fetching
    const state = get();
    if (state.isAuthenticated && state.user) {
      set({ isLoading: false });
      return;
    }

    // Deduplicate concurrent calls — share a single in-flight request
    if (_fetchMePromise) {
      await _fetchMePromise;
      return;
    }

    const doFetch = async () => {
      try {
        // #412/#422: a 408, a 429, a 5xx or a dropped connection keeps the session and retries
        // (honouring Retry-After) behind the shared Reconnecting notice; any other 4xx signs out.
        const session = await loadSession(fetchSessionAttempt('/b3/api/auth/me'));
        if (session.kind === 'signed_out') {
          set({ user: null, isAuthenticated: false, isLoading: false });
          return;
        }
        const user = session.data.data;
        set({
          user: {
            id: user.id,
            email: user.email,
            display_name: user.display_name,
            avatar_url: user.avatar_url ?? null,
            org_id: user.org_id,
            role: user.role,
            is_superuser: user.is_superuser === true,
          },
          isAuthenticated: true,
          isLoading: false,
        });
      } finally {
        _fetchMePromise = null;
      }
    };

    _fetchMePromise = doFetch();
    await _fetchMePromise;
  },
}));

// Expose the store on a global so api.ts can read org_id without circular imports.
(globalThis as any).__boltAuthStore = useAuthStore;
