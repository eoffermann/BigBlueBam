/**
 * The per-org maximum attachment size (banter_settings.max_file_size_mb, default 25 MB). One rule
 * for every place Banter accepts bytes: the direct upload, the presigned-upload request, and the
 * post-time promotion of a presigned upload's staged object (#496), which is the only point where
 * the real size of a presigned PUT is known.
 */
import { getBanterSettingsCached } from '../services/settings-cache.js';

export const DEFAULT_MAX_FILE_SIZE_MB = 25;

export async function getOrgMaxFileSizeBytes(orgId: string): Promise<number> {
  const settings = await getBanterSettingsCached(orgId);
  const mb = settings?.max_file_size_mb ?? DEFAULT_MAX_FILE_SIZE_MB;
  return mb * 1024 * 1024;
}
