import { describe, it, expect } from 'vitest';
import { canArchiveDiagram } from '../src/lib/org-role';

// Archiving a diagram needs the member role or higher and the diagram's
// creator, or an org admin or owner (docs/apps/blueprint/help.md). The SPA
// shows the Archive controls only to those callers.

const ME = 'u-me';
const mine = { created_by: ME };
const theirs = { created_by: 'u-other' };

describe('canArchiveDiagram', () => {
  it('lets a member archive a diagram they created', () => {
    expect(canArchiveDiagram({ id: ME, role: 'member' }, mine)).toBe(true);
  });

  it("does not let a member archive someone else's diagram", () => {
    expect(canArchiveDiagram({ id: ME, role: 'member' }, theirs)).toBe(false);
  });

  for (const role of ['viewer', 'guest']) {
    it(`does not let an org ${role} archive, even a diagram they created`, () => {
      expect(canArchiveDiagram({ id: ME, role }, mine)).toBe(false);
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`lets an org ${role} archive any diagram`, () => {
      expect(canArchiveDiagram({ id: ME, role }, theirs)).toBe(true);
    });
  }

  it('lets a SuperUser archive any diagram', () => {
    expect(canArchiveDiagram({ id: ME, role: 'viewer', is_superuser: true }, theirs)).toBe(true);
  });

  it('hides the control while the user or diagram is still loading', () => {
    expect(canArchiveDiagram(null, mine)).toBe(false);
    expect(canArchiveDiagram({ id: ME, role: 'admin' }, undefined)).toBe(false);
  });
});
