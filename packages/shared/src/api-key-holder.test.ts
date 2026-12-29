import { describe, it, expect } from 'vitest';
import { apiKeyHolder } from './api-key-holder.js';

const USER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';

describe('apiKeyHolder', () => {
  it('drops SuperUser powers for a key someone else minted', () => {
    const u = apiKeyHolder({ id: USER, is_superuser: true }, { minted_by: ADMIN });
    expect(u.is_superuser).toBe(false);
    expect(u.id).toBe(USER);
  });

  it('keeps a self-minted key unchanged', () => {
    const user = { id: USER, is_superuser: true };
    expect(apiKeyHolder(user, { minted_by: null })).toBe(user);
    expect(apiKeyHolder(user, { minted_by: USER })).toBe(user);
    expect(apiKeyHolder(user, {})).toBe(user);
  });
});
