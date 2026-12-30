import { describe, it, expect } from 'vitest';
import { canCreateDiagram } from '../src/lib/org-role';

// Creating a diagram needs the org member role or higher (blueprint-api
// diagrams.routes.ts). The SPA shows the New diagram controls only to those
// callers.

describe('canCreateDiagram', () => {
  for (const role of ['member', 'admin', 'owner']) {
    it(`lets an org ${role} create diagrams`, () => {
      expect(canCreateDiagram({ id: 'u', role })).toBe(true);
    });
  }

  for (const role of ['viewer', 'guest']) {
    it(`hides the create controls from an org ${role}`, () => {
      expect(canCreateDiagram({ id: 'u', role })).toBe(false);
    });
  }

  it('lets a SuperUser create diagrams', () => {
    expect(canCreateDiagram({ id: 'u', role: 'viewer', is_superuser: true })).toBe(true);
  });

  it('hides the controls while the user is still loading', () => {
    expect(canCreateDiagram(null)).toBe(false);
  });
});
