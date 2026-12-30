/**
 * Boot check for internal service addresses.
 *
 * Every address a service's code reads (`process.env.BOOK_API_INTERNAL_URL ??
 * 'http://book-api:4012'` and the like) falls back to a Docker Compose host.
 * Those hosts do not exist on Railway, so an unset key there means the calls
 * fail, usually with the error swallowed. The list also holds
 * INTERNAL_SERVICE_SECRET wherever a service calls another (an unset secret
 * makes the receiver refuse the call). The per-service key list is
 * generated from the code by scripts/check-internal-urls.mjs, which also fails
 * lint and deploy checks; this module is the runtime side.
 *
 * The check runs on Railway (RAILWAY_ENVIRONMENT_ID is set there) or when
 * BBB_CHECK_INTERNAL_ADDRESSES=1. Under Docker Compose the fallbacks are
 * correct, so it stays off. BBB_CHECK_INTERNAL_ADDRESSES=0 turns it off.
 *
 * It never stops a service: callers log the problems and report them on
 * readiness, so a missing key shows up at once without an outage.
 *
 * Node-only (reads process.env), so it ships as its own subpath export.
 */

import { INTERNAL_ADDRESS_KEYS } from './internal-address-keys.generated.js';

export { INTERNAL_ADDRESS_KEYS };

type Env = Record<string, string | undefined>;

export interface InternalAddressProblem {
  key: string;
  problem: 'unset' | 'docker-only-host';
}

/** A URL whose host has no dot (a Compose service name), or localhost. */
export function isDockerOnlyUrl(url: string): boolean {
  const m = /^https?:\/\/([^/:?#]+)/i.exec(url);
  if (!m) return false;
  const host = (m[1] ?? '').toLowerCase();
  return host === 'localhost' || !host.includes('.');
}

export function internalAddressCheckApplies(env: Env = process.env): boolean {
  const flag = env.BBB_CHECK_INTERNAL_ADDRESSES;
  if (flag === '0') return false;
  return flag === '1' || Boolean(env.RAILWAY_ENVIRONMENT_ID);
}

/** Keys this service reads that are unset or point at a Docker-only host. */
export function findInternalAddressProblems(
  service: string,
  env: Env = process.env,
): InternalAddressProblem[] {
  if (!internalAddressCheckApplies(env)) return [];
  const problems: InternalAddressProblem[] = [];
  for (const key of INTERNAL_ADDRESS_KEYS[service] ?? []) {
    const value = env[key]?.trim();
    if (!value) problems.push({ key, problem: 'unset' });
    else if (isDockerOnlyUrl(value)) problems.push({ key, problem: 'docker-only-host' });
  }
  return problems;
}

export interface ErrorLogger {
  error(obj: object, msg: string): void;
}

/**
 * Runs the check and logs one loud error naming each bad key (names only,
 * never values). Returns the problems so the caller can report readiness.
 */
export function reportInternalAddressProblems(
  service: string,
  log: ErrorLogger,
  env: Env = process.env,
): InternalAddressProblem[] {
  const problems = findInternalAddressProblems(service, env);
  if (problems.length) {
    const list = problems.map((p) => `${p.key} (${p.problem})`).join(', ');
    const msg = [
      `INTERNAL ADDRESS MISSING: ${service} has ${problems.length} internal address or secret`,
      `key(s) that will not work on this deployment: ${list}.`,
      'Calls that use them will fail.',
      'Set them on the service (railway/env-vars.md lists the values).',
    ].join(' ');
    log.error({ service, internal_address_problems: problems }, msg);
  }
  return problems;
}
