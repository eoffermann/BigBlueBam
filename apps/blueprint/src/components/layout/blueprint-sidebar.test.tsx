// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// The sidebar offers "New diagram" only to people the API lets create a
// diagram (canCreateDiagram: the member role or higher, or a SuperUser),
// the same rule the diagram list page applies to its own create controls.

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const auth = vi.hoisted(() => ({
  user: null as null | { id: string; role: string; is_superuser?: boolean },
}));

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: { user: typeof auth.user }) => unknown) => select({ user: auth.user }),
}));
vi.mock('@bigbluebam/ui/sidebar-footer', () => ({
  SidebarPlatformFooter: () => null,
}));

import { BlueprintSidebar } from './blueprint-sidebar';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  auth.user = null;
});

function newDiagramButtons(): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'New diagram');
}

function render(onNewDiagram = vi.fn()) {
  act(() => {
    root.render(
      <BlueprintSidebar activeFilter="all" onFilterChange={() => {}} onNewDiagram={onNewDiagram} />,
    );
  });
  return onNewDiagram;
}

describe('BlueprintSidebar New diagram button', () => {
  for (const role of ['viewer', 'guest']) {
    it(`is not shown to an org ${role}`, () => {
      auth.user = { id: 'u', role };
      render();
      expect(newDiagramButtons()).toHaveLength(0);
      expect(container.textContent).toContain('All diagrams');
    });
  }

  it('is not shown while the user is still loading', () => {
    render();
    expect(newDiagramButtons()).toHaveLength(0);
  });

  it('is shown exactly to an org member, admin, owner or SuperUser, and opens the new diagram dialog', () => {
    const cases: Array<{ user: typeof auth.user; shown: boolean }> = [
      { user: { id: 'u', role: 'member' }, shown: true },
      { user: { id: 'u', role: 'admin' }, shown: true },
      { user: { id: 'u', role: 'owner' }, shown: true },
      { user: { id: 'u', role: 'viewer', is_superuser: true }, shown: true },
      { user: { id: 'u', role: 'viewer' }, shown: false },
      { user: { id: 'u', role: 'guest' }, shown: false },
    ];
    for (const c of cases) {
      auth.user = c.user;
      const onNew = render();
      const buttons = newDiagramButtons();
      expect(buttons, JSON.stringify(c.user)).toHaveLength(c.shown ? 1 : 0);
      if (c.shown) {
        act(() => buttons[0]!.click());
        expect(onNew).toHaveBeenCalledTimes(1);
      }
    }
  });
});
