import { describe, it, expect, vi } from 'vitest';

// The Beacon read rule (lib/beacon-access.ts), as listBeacons, the graph and
// the can_access preflight apply it: Public and Organization beacons are for
// every member of the org; a Project beacon is for its owner, its creator
// and members of its project, so a Project beacon with no project is only
// for its owner and creator.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));

import { evaluateBeaconAccess } from '../src/lib/beacon-access.js';

const ORG = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const OWNER = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const READER = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const PROJECT = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';

function beacon(visibility: string, project_id: string | null) {
  return { organization_id: ORG, project_id, visibility, owned_by: OWNER, created_by: OWNER };
}
const reader = { userId: READER, orgId: ORG, role: 'member', isSuperuser: false };
const owner = { userId: OWNER, orgId: ORG, role: 'member', isSuperuser: false };

describe('Beacon read rule', () => {
  it('a Project beacon with no project is not readable by another org member', () => {
    expect(evaluateBeaconAccess(beacon('Project', null), reader, false).canRead).toBe(false);
  });

  it('a Project beacon with no project stays readable by its owner', () => {
    expect(evaluateBeaconAccess(beacon('Project', null), owner, false).canRead).toBe(true);
  });

  it('a Project beacon is readable by a member of its project and not by others', () => {
    expect(evaluateBeaconAccess(beacon('Project', PROJECT), reader, true).canRead).toBe(true);
    expect(evaluateBeaconAccess(beacon('Project', PROJECT), reader, false).canRead).toBe(false);
  });

  it('Public and Organization beacons are readable by every member of the org', () => {
    expect(evaluateBeaconAccess(beacon('Public', null), reader, false).canRead).toBe(true);
    expect(evaluateBeaconAccess(beacon('Organization', null), reader, false).canRead).toBe(true);
  });

  it('a Public beacon is not readable from another org', () => {
    const outsider = { ...reader, orgId: 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5' };
    expect(evaluateBeaconAccess(beacon('Public', null), outsider, false).canRead).toBe(false);
  });
});
