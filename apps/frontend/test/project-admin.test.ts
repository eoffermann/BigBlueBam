// Project integrations (Slack, GitHub, outbound webhooks) are edited only
// by project admins. The settings page uses canManageProject() to hide or
// disable write controls and projectWriteErrorMessage() to show why a save
// failed.
import { describe, it, expect } from 'vitest';
import { canManageProject, projectWriteErrorMessage } from '@/lib/project-admin';
import { ApiError } from '@/lib/api';

describe('canManageProject', () => {
  it('allows a project admin', () => {
    expect(canManageProject({ is_superuser: false }, { membership_role: 'admin' })).toBe(true);
  });

  it('does not allow a plain project member or viewer', () => {
    expect(canManageProject({ is_superuser: false }, { membership_role: 'member' })).toBe(false);
    expect(canManageProject({ is_superuser: false }, { membership_role: 'viewer' })).toBe(false);
  });

  it('does not allow when the project or user is unknown', () => {
    expect(canManageProject(null, { membership_role: 'member' })).toBe(false);
    expect(canManageProject({ is_superuser: false }, undefined)).toBe(false);
  });

  it('allows a SuperUser in any project', () => {
    expect(canManageProject({ is_superuser: true }, { membership_role: 'member' })).toBe(true);
    expect(canManageProject({ is_superuser: true }, undefined)).toBe(true);
  });
});

describe('projectWriteErrorMessage', () => {
  it('explains a 403 as needing the project admin role', () => {
    const err = new ApiError(403, 'FORBIDDEN', 'Project admin role required');
    expect(projectWriteErrorMessage(err)).toBe('Only project admins can change this setting.');
  });

  it('shows the API message for other failures', () => {
    const err = new ApiError(400, 'VALIDATION_ERROR', 'webhook_url must be an https URL');
    expect(projectWriteErrorMessage(err)).toBe('Could not save: webhook_url must be an https URL');
  });

  it('has a fallback when there is no message', () => {
    expect(projectWriteErrorMessage(undefined)).toBe('Could not save. Try again.');
  });
});
