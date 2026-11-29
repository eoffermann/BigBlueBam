import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import { orgDb, resolveOrgId, withOrgScope } from '../utils/org-scope.js';

export interface SprintCloseJobData {
  sprint_id: string;
  project_id: string;
}

export async function processSprintCloseJob(
  job: Job<SprintCloseJobData>,
  logger: Logger,
): Promise<void> {
  const { sprint_id, project_id } = job.data;

  logger.info({ jobId: job.id, sprint_id, project_id }, 'Processing sprint close job');

  // tasks and sprints are RLS-protected: the project's org comes from the definer resolver
  // (migration 0325) and both statements run with that org bound (#447). Unbound, the velocity
  // read summed nothing and the sprint UPDATE matched no row.
  const orgId = await resolveOrgId('project', project_id);
  if (!orgId) {
    logger.warn({ jobId: job.id, sprint_id, project_id }, 'Sprint close: project not found, skipping');
    return;
  }

  const velocity = await withOrgScope(orgId, async () => {
    const db = orgDb();
    // Calculate velocity: sum of story_points for tasks in a "done" state category
    const velocityResult = await db.execute(sql`
      SELECT COALESCE(SUM(t.story_points), 0)::int AS velocity
      FROM tasks t
      JOIN task_states ts ON ts.id = t.state_id
      WHERE t.sprint_id = ${sprint_id}
        AND t.project_id = ${project_id}
        AND ts.category = 'done'
    `);

    const sum = Number(velocityResult[0]?.velocity ?? 0);

    // Update the sprint record with the calculated velocity and closed_at timestamp
    await db.execute(sql`
      UPDATE sprints
      SET velocity = ${sum},
          closed_at = NOW(),
          status = 'completed',
          updated_at = NOW()
      WHERE id = ${sprint_id}
    `);
    return sum;
  });

  logger.info(
    { jobId: job.id, sprint_id, project_id, velocity },
    'Sprint closed successfully',
  );
}
