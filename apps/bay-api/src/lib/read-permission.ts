// Permission check for code paths that no route preHandler covers, such as
// the realtime socket, and the share-link list deciding whether a caller may
// see working tokens. It asks the same resolver as fastify.requireCan and
// follows the same BBB_PERMISSIONS_ENFORCE modes: 'off' allows without
// asking, 'warn' asks (so the check is measured) and allows, 'on' returns
// the resolver's answer, or 'unavailable' when the resolver cannot answer.

import { callDualRead } from '@bigbluebam/permissions';
import { env } from '../env.js';

export type PermissionCheck = 'allow' | 'deny' | 'unavailable';

export interface PermissionSubject {
  id: string;
  org_id: string;
  active_org_id?: string | null;
  api_key_scope?: string | null;
}

export async function checkPermission(
  user: PermissionSubject,
  permissionId: string,
  route: { method: string; path: string },
): Promise<PermissionCheck> {
  const mode = env.BBB_PERMISSIONS_ENFORCE;
  if (mode === 'off') return 'allow';
  const outcome = await callDualRead(
    { apiInternalUrl: env.BBB_API_INTERNAL_URL, internalSecret: env.INTERNAL_SERVICE_SECRET ?? '' },
    {
      user_id: user.id,
      permission_id: permissionId,
      scope: { org_id: user.active_org_id ?? user.org_id, project_id: null },
      route_method: route.method,
      route_path: route.path,
      source: 'bay-api',
      api_key_scope: user.api_key_scope ?? null,
    },
  );
  if (mode !== 'on') return 'allow';
  if (outcome.kind === 'unavailable') return 'unavailable';
  return outcome.decision === 'allow' ? 'allow' : 'deny';
}
