/**
 * Outbound half of the Bam to Blueprint two-way title/description sync.
 *
 * POSTs a task change to blueprint-api's /internal/sync-from-task. The
 * sync is best-effort: the canonical task write has already landed, so a
 * failure never reaches the caller. A refusal other than 404 is logged,
 * though, because it usually means the two services disagree on the
 * payload (for example after deploying one without the other), and every
 * sync would otherwise be dropped without a trace. 404 is the normal
 * answer when no node in the task's org links to it.
 */
export interface TaskSyncPayload {
  task_id: string;
  org_id: string;
  title?: string;
  description?: string | null;
}

export async function postTaskSyncToBlueprint(
  blueprintUrl: string,
  secret: string,
  payload: TaskSyncPayload,
): Promise<void> {
  const res = await fetch(`${blueprintUrl}/internal/sync-from-task`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Secret': secret,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok && res.status !== 404) {
    console.warn(
      `[blueprint-sync] blueprint-api refused the task sync for ${payload.task_id}: HTTP ${res.status}`,
    );
  }
}
