// Compatibility facade: the closed permission-answer contract is canonical in
// contracts because every execution boundary must enforce it without depending
// on the trust-policy package.

export {
  describeInvalidResolution,
  normalizePermissionResolution,
} from "@codepilot/contracts/permissionResolution.js";
