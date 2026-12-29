import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/app';

// The member invitation email for an existing account links to
// /b3/invitations, where the invitee accepts or declines while signed in.

describe('organization invitations route', () => {
  it('routes /b3/invitations to the invitations page', () => {
    expect(parseRoute('/b3/invitations')).toEqual({ page: 'org-invitations' });
    expect(parseRoute('/b3/invitations/')).toEqual({ page: 'org-invitations' });
  });

  it('does not capture guest acceptance links', () => {
    expect(parseRoute('/b3/guests/accept/abc')).toEqual({ page: 'guest-accept', token: 'abc' });
  });
});
