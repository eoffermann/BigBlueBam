/**
 * The name every Bolt run credential row carries (see
 * services/bolt-run-credential.service.ts). It is reserved: no other key may
 * use it, so it identifies run credentials wherever keys are listed, revoked
 * or purged. No imports, so the CLI can use it without opening the app's
 * database connection.
 */
export const RUN_CREDENTIAL_KEY_NAME = 'Bolt automation run (temporary)';

/** True when a key name is the reserved run credential name, however cased or padded. */
export function isRunCredentialKeyName(name: string): boolean {
  return name.trim().toLowerCase() === RUN_CREDENTIAL_KEY_NAME.toLowerCase();
}
