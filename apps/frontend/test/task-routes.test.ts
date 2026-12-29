import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/app';

// /b3/tasks/<uuid> is the link that task-assignment notifications, Banter
// task embeds, the Banter feed and expertise results all produce. It used to
// fall through to the dashboard; it now resolves to the task like a ref.

const TASK_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';

describe('Bam task routes', () => {
  it('routes /b3/tasks/<uuid> to the task resolver', () => {
    expect(parseRoute(`/b3/tasks/${TASK_ID}`)).toEqual({ page: 'task-id', taskId: TASK_ID });
  });

  it('still routes /b3/tasks/ref/<REF>', () => {
    expect(parseRoute('/b3/tasks/ref/BAM-123')).toEqual({ page: 'task-ref', ref: 'BAM-123' });
  });

  it('does not treat other /tasks paths as a task id', () => {
    expect(parseRoute('/b3/tasks/not-a-uuid')).not.toMatchObject({ page: 'task-id' });
  });
});
