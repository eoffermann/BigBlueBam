// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// The People panel offers the add, role and remove controls only to people
// who may change who has access (the diagram's my_access.can_manage). Anyone
// else sees the list read-only and can only leave the diagram themselves.

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ME = 'user-me';
const OTHER = 'user-other';

const mutateAdd = vi.fn();
const mutateRemove = vi.fn();

vi.mock('@/hooks/use-collaborators', () => ({
  useCollaborators: () => ({
    isLoading: false,
    data: {
      data: [
        { id: 'c1', diagram_id: 'd1', user_id: ME, role: 'editor' },
        { id: 'c2', diagram_id: 'd1', user_id: OTHER, role: 'viewer' },
      ],
    },
  }),
  useAddCollaborator: () => ({ mutate: mutateAdd, isPending: false }),
  useRemoveCollaborator: () => ({ mutate: mutateRemove, isPending: false }),
}));
vi.mock('@/hooks/use-people', () => ({
  usePeople: () => ({ data: [], isLoading: false }),
  usePeopleMap: () => ({ nameFor: (id: string) => (id === ME ? 'Me Myself' : 'Other Person') }),
}));
vi.mock('@/hooks/use-comments', () => ({
  useComments: () => ({ data: { data: [] }, isLoading: false }),
  useAddComment: () => ({ mutate: vi.fn(), isPending: false }),
  usePatchComment: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/hooks/use-diagrams', () => ({
  useVersions: () => ({ data: { data: [] }, isLoading: false }),
  useSnapshotVersion: () => ({ mutate: vi.fn(), isPending: false }),
  useRestoreVersion: () => ({ mutate: vi.fn(), isPending: false }),
}));

import { CollaboratorsPanel } from './editor-panels';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as Record<string, unknown>).__blueprintAuthStore = {
    getState: () => ({ user: { id: ME } }),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mutateAdd.mockClear();
  mutateRemove.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (globalThis as Record<string, unknown>).__blueprintAuthStore;
});

function render(canManage: boolean) {
  act(() => {
    root.render(<CollaboratorsPanel diagramId="d1" canManage={canManage} />);
  });
}

describe('CollaboratorsPanel', () => {
  it('offers add, role and remove controls to someone who manages the diagram', () => {
    render(true);
    expect(container.querySelector('input[placeholder="Add by name or email"]')).not.toBeNull();
    const selects = container.querySelectorAll('select');
    expect(selects).toHaveLength(2);
    selects.forEach((s) => expect(s.disabled).toBe(false));
    expect(container.querySelectorAll('button[title="Remove collaborator"]')).toHaveLength(2);
  });

  it('shows the list read-only to someone who does not manage it', () => {
    render(false);
    expect(container.querySelector('input[placeholder="Add by name or email"]')).toBeNull();
    expect(container.textContent).toContain('Only the diagram owner');
    container.querySelectorAll('select').forEach((s) => expect(s.disabled).toBe(true));
    expect(container.querySelectorAll('button[title="Remove collaborator"]')).toHaveLength(0);
  });

  it('still lets a non-manager leave the diagram', () => {
    render(false);
    const leave = container.querySelectorAll<HTMLButtonElement>('button[title="Leave diagram"]');
    expect(leave).toHaveLength(1);
    act(() => leave[0]!.click());
    expect(mutateRemove).toHaveBeenCalledWith(ME);
  });
});
