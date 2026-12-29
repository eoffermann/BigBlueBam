/**
 * Settings > Helpdesk: the org's client-facing helpdesk portal settings.
 *
 * Backed by helpdesk-api GET/PATCH /helpdesk/settings (reached through the
 * /helpdesk-api/ nginx alias). helpdesk-api acts on the session's active org
 * and only its owners and admins may read or change these settings.
 *
 * The form is shown only when the settings were actually loaded. A refusal
 * (403) shows the owners/admins message, and any other failed load shows an
 * error with Retry, never client defaults that a Save would write back.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaginatedResponse, Project } from '@bigbluebam/shared';
import { Button } from '@/components/common/button';
import { api } from '@/lib/api';

const SETTINGS_URL = '/helpdesk-api/helpdesk/settings';

export const HELPDESK_ADMIN_ONLY_MESSAGE =
  'Only owners and admins of this organization can view or change helpdesk settings.';

interface HelpdeskSettingsData {
  require_email_verification?: boolean;
  allowed_email_domains?: string[];
  default_project_id?: string | null;
  default_phase_id?: string | null;
  welcome_message?: string | null;
  categories?: string[];
  notify_on_status_change?: boolean;
  notify_on_agent_reply?: boolean;
}

export type HelpdeskSettingsLoad =
  | { status: 'ok'; data: HelpdeskSettingsData }
  | { status: 'forbidden' }
  | { status: 'error'; message: string };

interface ErrorBody {
  error?: { message?: string; details?: Array<{ field?: string; issue?: string }> };
}

/** One line for an API error envelope, including any field details. */
export function describeHelpdeskError(body: unknown, fallback: string): string {
  const err = (body as ErrorBody | null)?.error;
  const message = err?.message ?? fallback;
  const details = (err?.details ?? [])
    .map((d) => [d.field, d.issue].filter(Boolean).join(': '))
    .filter(Boolean);
  return details.length > 0 ? `${message} (${details.join('; ')})` : message;
}

export async function loadHelpdeskSettings(): Promise<HelpdeskSettingsLoad> {
  let res: Response;
  try {
    res = await fetch(SETTINGS_URL, { credentials: 'include' });
  } catch {
    return { status: 'error', message: 'Could not load helpdesk settings.' };
  }
  if (res.status === 403) return { status: 'forbidden' };
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    return { status: 'error', message: describeHelpdeskError(body, 'Could not load helpdesk settings.') };
  }
  const data = (body as { data?: HelpdeskSettingsData } | null)?.data ?? (body as HelpdeskSettingsData | null);
  if (!data || typeof data !== 'object') {
    return { status: 'error', message: 'Could not load helpdesk settings.' };
  }
  return { status: 'ok', data };
}

function csrfHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const match = typeof document !== 'undefined'
    ? document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)
    : null;
  if (match?.[1]) headers['X-CSRF-Token'] = decodeURIComponent(match[1]);
  return headers;
}

export function HelpdeskSettingsTab() {
  const queryClient = useQueryClient();

  const [requireVerification, setRequireVerification] = useState(false);
  const [allowedDomains, setAllowedDomains] = useState('');
  const [defaultProject, setDefaultProject] = useState('');
  const [defaultPhase, setDefaultPhase] = useState('');
  const [welcomeMessage, setWelcomeMessage] = useState('');
  const [categories, setCategories] = useState('');
  const [notifyOnStatus, setNotifyOnStatus] = useState(true);
  const [notifyOnReply, setNotifyOnReply] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: ['helpdesk-settings'],
    queryFn: loadHelpdeskSettings,
  });
  const load = settingsQuery.data;
  const loaded = load?.status === 'ok';

  const { data: projectsRes } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.get<PaginatedResponse<Project>>('/projects'),
    enabled: loaded,
  });
  const projects = projectsRes?.data ?? [];

  const { data: phasesRes } = useQuery({
    queryKey: ['project-phases', defaultProject],
    queryFn: () => api.get<{ data: { id: string; name: string }[] }>(`/projects/${defaultProject}/phases`),
    enabled: loaded && !!defaultProject,
  });
  const phases = phasesRes?.data ?? [];

  useEffect(() => {
    if (load?.status !== 'ok') return;
    const s = load.data;
    setRequireVerification(s.require_email_verification ?? false);
    setAllowedDomains((s.allowed_email_domains ?? []).join(', '));
    setDefaultProject(s.default_project_id ?? '');
    setDefaultPhase(s.default_phase_id ?? '');
    setWelcomeMessage(s.welcome_message ?? '');
    setCategories((s.categories ?? []).join('\n'));
    setNotifyOnStatus(s.notify_on_status_change ?? true);
    setNotifyOnReply(s.notify_on_agent_reply ?? true);
  }, [load]);

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      // No X-Org-Slug: helpdesk-api uses this session's active org, and only
      // its owners and admins may save.
      const res = await fetch(SETTINGS_URL, {
        method: 'PATCH',
        credentials: 'include',
        headers: csrfHeaders(),
        body: JSON.stringify({
          require_email_verification: requireVerification,
          allowed_email_domains: allowedDomains.split(',').map((d) => d.trim()).filter(Boolean),
          default_project_id: defaultProject || null,
          default_phase_id: defaultPhase || null,
          welcome_message: welcomeMessage,
          categories: categories.split('\n').map((c) => c.trim()).filter(Boolean),
          notify_on_status_change: notifyOnStatus,
          notify_on_agent_reply: notifyOnReply,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setSaveError(
          res.status === 403
            ? HELPDESK_ADMIN_ONLY_MESSAGE
            : describeHelpdeskError(body, 'Could not save helpdesk settings.'),
        );
        return;
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      queryClient.invalidateQueries({ queryKey: ['helpdesk-settings'] });
    } catch {
      setSaveError('Could not save helpdesk settings.');
    } finally {
      setSaving(false);
    }
  };

  const header = (
    <div>
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100 mb-1">Helpdesk Settings</h2>
      <p className="text-sm text-zinc-500">Configure the client-facing helpdesk portal.</p>
    </div>
  );
  const shell = 'bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800 p-6 space-y-6';

  if (!load) {
    return (
      <div className={shell}>
        {header}
        <p className="text-sm text-zinc-500">Loading helpdesk settings...</p>
      </div>
    );
  }

  if (load.status === 'forbidden') {
    return (
      <div className={shell}>
        {header}
        <p role="alert" className="text-sm text-zinc-600 dark:text-zinc-400">{HELPDESK_ADMIN_ONLY_MESSAGE}</p>
      </div>
    );
  }

  if (load.status === 'error') {
    return (
      <div className={shell}>
        {header}
        <p role="alert" className="text-sm text-red-600">{load.message}</p>
        <Button variant="secondary" onClick={() => settingsQuery.refetch()} loading={settingsQuery.isFetching}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className={shell}>
      {header}

      {/* Require email verification */}
      <label className="flex items-center justify-between">
        <span className="text-sm text-zinc-700 dark:text-zinc-300">Require email verification for helpdesk signups</span>
        <input
          type="checkbox"
          checked={requireVerification}
          onChange={(e) => setRequireVerification(e.target.checked)}
          className="rounded border-zinc-300 text-primary-600 focus:ring-primary-500"
        />
      </label>

      {/* Allowed email domains */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="helpdesk-allowed-domains" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Allowed email domains</label>
        <input
          id="helpdesk-allowed-domains"
          type="text"
          placeholder="example.com, acme.org"
          value={allowedDomains}
          onChange={(e) => setAllowedDomains(e.target.value)}
          className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 dark:text-zinc-100"
        />
        <p className="text-xs text-zinc-400">Comma-separated. Leave blank to allow all domains.</p>
      </div>

      {/* Default project */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="helpdesk-default-project" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Default project for new tickets</label>
        <select
          id="helpdesk-default-project"
          value={defaultProject}
          onChange={(e) => {
            setDefaultProject(e.target.value);
            setDefaultPhase('');
          }}
          className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 dark:text-zinc-100"
        >
          <option value="">-- Select Project --</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </div>

      {/* Default phase */}
      {defaultProject && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="helpdesk-default-phase" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Default phase for new tickets</label>
          <select
            id="helpdesk-default-phase"
            value={defaultPhase}
            onChange={(e) => setDefaultPhase(e.target.value)}
            className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 dark:text-zinc-100"
          >
            <option value="">-- Select Phase --</option>
            {phases.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
      )}

      {/* Welcome message */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="helpdesk-welcome-message" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Welcome message</label>
        <textarea
          id="helpdesk-welcome-message"
          placeholder="Welcome to our helpdesk! How can we help you today?"
          value={welcomeMessage}
          onChange={(e) => setWelcomeMessage(e.target.value)}
          rows={3}
          className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 dark:text-zinc-100 resize-y"
        />
        <p className="text-xs text-zinc-400">Shown on the helpdesk portal landing page.</p>
      </div>

      {/* Ticket categories */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="helpdesk-categories" className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Ticket categories</label>
        <textarea
          id="helpdesk-categories"
          placeholder={'Bug Report\nFeature Request\nBilling\nGeneral Inquiry'}
          value={categories}
          onChange={(e) => setCategories(e.target.value)}
          rows={4}
          className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 dark:text-zinc-100 resize-y"
        />
        <p className="text-xs text-zinc-400">One category per line.</p>
      </div>

      {/* Notification toggles */}
      <label className="flex items-center justify-between">
        <span className="text-sm text-zinc-700 dark:text-zinc-300">Notify client on status change</span>
        <input
          type="checkbox"
          checked={notifyOnStatus}
          onChange={(e) => setNotifyOnStatus(e.target.checked)}
          className="rounded border-zinc-300 text-primary-600 focus:ring-primary-500"
        />
      </label>

      <label className="flex items-center justify-between">
        <span className="text-sm text-zinc-700 dark:text-zinc-300">Notify client on agent reply</span>
        <input
          type="checkbox"
          checked={notifyOnReply}
          onChange={(e) => setNotifyOnReply(e.target.checked)}
          className="rounded border-zinc-300 text-primary-600 focus:ring-primary-500"
        />
      </label>

      <div className="flex items-center gap-3">
        <Button onClick={handleSave} loading={saving}>Save Settings</Button>
        {saved && <span className="text-sm text-green-600">Saved!</span>}
        {saveError && <span className="text-sm text-red-600">{saveError}</span>}
      </div>
    </div>
  );
}
