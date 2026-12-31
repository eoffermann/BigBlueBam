import { describe, it, expect } from 'vitest';
import {
  isHelpdeskAgent,
  HELPDESK_AGENT_REQUIRED_MESSAGE,
  type HelpdeskAgentFacts,
} from './helpdesk-agent.js';
import { membershipOrgRole } from './org-role.js';

function facts(over: Partial<HelpdeskAgentFacts>): HelpdeskAgentFacts {
  return { isSuperuser: false, isMember: true, orgRole: 'member', hasActiveAgentKey: false, ...over };
}

describe('isHelpdeskAgent', () => {
  it('allows owners and admins of the org without a key', () => {
    expect(isHelpdeskAgent(facts({ orgRole: 'owner' }))).toBe(true);
    expect(isHelpdeskAgent(facts({ orgRole: 'admin' }))).toBe(true);
  });

  it('allows a member only when they hold a live helpdesk agent key', () => {
    expect(isHelpdeskAgent(facts({ orgRole: 'member', hasActiveAgentKey: true }))).toBe(true);
    expect(isHelpdeskAgent(facts({ orgRole: 'member', hasActiveAgentKey: false }))).toBe(false);
  });

  it('treats a custom-group membership (no built-in role) as a member', () => {
    const orgRole = membershipOrgRole(true, null);
    expect(isHelpdeskAgent(facts({ orgRole, hasActiveAgentKey: true }))).toBe(true);
    expect(isHelpdeskAgent(facts({ orgRole, hasActiveAgentKey: false }))).toBe(false);
  });

  it('treats a membership with no group row, or an unknown role, as a guest, even with a key', () => {
    expect(isHelpdeskAgent(facts({ orgRole: membershipOrgRole(false, null), hasActiveAgentKey: true }))).toBe(false);
    expect(isHelpdeskAgent(facts({ orgRole: null, hasActiveAgentKey: true }))).toBe(false);
  });

  it('never allows viewers or guests, even with a key', () => {
    for (const orgRole of ['viewer', 'guest']) {
      expect(isHelpdeskAgent(facts({ orgRole }))).toBe(false);
      expect(isHelpdeskAgent(facts({ orgRole, hasActiveAgentKey: true }))).toBe(false);
    }
  });

  it('refuses unknown roles and non-members', () => {
    expect(isHelpdeskAgent(facts({ orgRole: 'contractor', hasActiveAgentKey: true }))).toBe(false);
    expect(isHelpdeskAgent(facts({ isMember: false, orgRole: 'admin', hasActiveAgentKey: true }))).toBe(false);
  });

  it('allows a SuperUser in any org', () => {
    expect(isHelpdeskAgent(facts({ isSuperuser: true, isMember: false, orgRole: null }))).toBe(true);
  });
});

describe('HELPDESK_AGENT_REQUIRED_MESSAGE', () => {
  // Agent keys are issued only with `cli create-helpdesk-agent-key` on the
  // server, so the refusal points at whoever runs the platform, not at org
  // owners and admins, who have no way to issue one.
  it('names the platform operator as the one who issues helpdesk agent keys', () => {
    expect(HELPDESK_AGENT_REQUIRED_MESSAGE).toMatch(/platform (operator|administrator)/i);
    expect(HELPDESK_AGENT_REQUIRED_MESSAGE).toMatch(/helpdesk agent key/i);
  });

  it('does not send a member to org owners or admins for access', () => {
    expect(HELPDESK_AGENT_REQUIRED_MESSAGE).not.toMatch(/ask an org owner or admin/i);
  });

  it('still opens with the sentence the Bam Helpdesk tab shows', () => {
    expect(HELPDESK_AGENT_REQUIRED_MESSAGE.startsWith('Only helpdesk agents can work support tickets.')).toBe(true);
  });
});
