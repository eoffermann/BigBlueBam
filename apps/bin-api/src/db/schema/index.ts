// Shared BBB table stubs (auth, users, orgs)
export {
  organizations,
  users,
  projects,
  sessions,
  apiKeys,
  organizationMemberships,
  projectMemberships,
  permissionGroups,
  accountGroupMemberships,
  impersonationSessions,
} from './bbb-refs.js';

// Bin-specific tables
export { binFolders } from './bin-folders.js';
export { binAssets } from './bin-assets.js';
export { binAssetVersions } from './bin-asset-versions.js';
export { binScanOverrideAudit } from './bin-scan-override-audit.js';
export { binDataSessions, binDataSchemas, binDataComments } from './bin-data-editor.js';
