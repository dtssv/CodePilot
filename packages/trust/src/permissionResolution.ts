// Compatibility facade: the closed permission-answer contract is canonical in
// contracts because every execution boundary must enforce it without depending
// on the trust-policy package.

export {
  alwaysAuditScope,
  alwaysPersistScope,
  describeInvalidResolution,
  isAlwaysGrant,
  normalizePermissionResolution,
  VALID_PERMISSION_RESOLUTIONS,
} from "@codepilot/contracts/permissionResolution.js";
