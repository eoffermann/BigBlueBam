import { defineWorkspace } from 'vitest/config';
import { dbTestProjects } from '../../vitest.db-policy.mjs';

// *.db.test.ts suites run under the workspace DB budget in vitest.db-policy.mjs (#385). The unit
// project keeps vitest's defaults, which is what bursar-api ran with before it had a DB suite.
export default defineWorkspace(dbTestProjects({ include: ['test/**/*.test.ts'] }));
