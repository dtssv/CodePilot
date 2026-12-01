// Re-export barrel — keep `from "./sandbox/sandbox.js"` stable.
export type {
  SandboxMode,
  ResolvedSandbox,
  WrappedCommand,
  SandboxBackend,
  SandboxEnforcement,
  SandboxUnavailable,
  ShellEnvOptions,
  PathCheckResult,
  DangerCheck,
} from "./types.js";
export { SANDBOX_PROMPT_EXTRA_ROOTS_CAP } from "./types.js";

export {
  formatSandboxPromptNote,
  resolveSandbox,
  refreshGitProtectedSubpaths,
  codepilotControlPaths,
  networkDenied,
  defaultNetworkMode,
  SENSITIVE_READ_PATHS,
  SENSITIVE_READ_TOOL_PATHS,
  SENSITIVE_WRITE_PATHS,
  sensitivePathHit,
  isDotenvSecretFile,
  gitMetadataWriteHit,
  writableRootForTarget,
  isWriteOutsideSandbox,
  isInsideWorkingSet,
  cloneSandbox,
  addWritableRoot,
  looksLikeSandboxWriteDenial,
  looksLikeSandboxNetworkDenial,
  assertPathAllowed,
  assertPathAllowedAsync,
  checkDangerousCommand,
  checkNetworkUpload,
} from "./policy.js";
export type { NetworkUploadCheck } from "./policy.js";

export {
  sandboxUnavailableHint,
  buildSandboxUnavailable,
  landlockLauncherCapabilities,
  landlockLauncherPath,
  detectSandboxBackend,
  detectSandboxEnforcement,
  resetSandboxBackendCache,
  slirp4netnsPath,
  proxyNetworkEnforcement,
} from "./backend.js";
export type { LandlockLauncherCapabilityReport } from "./backend.js";

export {
  shellQuote,
  buildSeatbeltProfile,
  shellEnvAllowed,
  modelShellEnv,
  wrapCommand,
  bwrapSensitiveMasks,
  winPathToWsl,
} from "./wrap.js";
