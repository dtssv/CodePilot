// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

export type { NetworkUploadCheck } from "./commandChecks.js";
export { checkDangerousCommand, checkNetworkUpload } from "./commandChecks.js";
export {
  widenSandboxForDenial,
  windowsIsmInWslHint,
} from "./denialDetection.js";
export {
  assertPathAllowed,
  assertPathAllowedAsync,
} from "./pathEnforcement.js";
export {
  addWritableRoot,
  cloneSandbox,
  isBroadWritableRoot,
  isInsideWorkingSet,
  isWriteOutsideSandbox,
  writableRootForTarget,
} from "./policyGeometry.js";
export {
  codepilotControlPaths,
  defaultNetworkMode,
  formatSandboxPromptNote,
  networkDenied,
  refreshGitProtectedSubpaths,
  resolveSandbox,
} from "./policyResolve.js";
export {
  controlPathHit,
  gitMetadataWriteHit,
  isCodepilotKeyConfigFile,
  isDotenvSecretFile,
  SENSITIVE_READ_PATHS,
  SENSITIVE_READ_TOOL_PATHS,
  SENSITIVE_WRITE_PATHS,
  sensitivePathHit,
  sensitiveReadPathsForJail,
} from "./sensitivePaths.js";
