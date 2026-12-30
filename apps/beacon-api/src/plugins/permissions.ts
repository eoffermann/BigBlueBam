// Wave D Phase 3: per-action permission enforcement for beacon-api.
//
// Registers the shared @bigbluebam/permissions HTTP plugin so route gates
// (fastify.requireCan and shadowOnly) can reach the resolver in the api.
// Mirrors the apps/api permissions plugin shape; the satellite difference
// is that the resolver call goes over HTTP rather than running in-process.

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';
import { env } from '../env.js';

function getCaller(request: FastifyRequest): {
  user_id: string | null;
  org_id: string | null;
  api_key_scope: string | null;
} {
  const user = request.user;
  return {
    user_id: user?.id ?? null,
    org_id: user?.active_org_id ?? user?.org_id ?? null,
    // Lets the resolver apply the API key scope ceiling (null for a session).
    api_key_scope: user?.api_key_scope ?? null,
  };
}

/**
 * Enforcement mode and resolver address for this service. The route gates
 * (fastify.requireCan) and the WebSocket connect check (socketPermitted in
 * ws handlers) both read them from here.
 */
export function resolverConfig() {
  return {
    mode: env.BBB_PERMISSIONS_ENFORCE,
    apiInternalUrl: env.BBB_API_INTERNAL_URL,
    internalSecret: env.INTERNAL_SERVICE_SECRET ?? '',
  };
}

const beaconPermissionsPlugin = fp(
  async (fastify: FastifyInstance) => {
    await fastify.register(httpPermissionsPlugin, {
      ...resolverConfig(),
      getCaller,
    });
    fastify.log.info({ mode: env.BBB_PERMISSIONS_ENFORCE }, 'beacon-api permissions plugin registered');
  },
  { name: 'beacon-permissions', dependencies: ['auth'] },
);

export default beaconPermissionsPlugin;
