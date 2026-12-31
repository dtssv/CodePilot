// Re-export barrel — keep `from "./sandbox/sandbox.js"` stable.

export type {
  DangerCheck,
  PathCheckResult,
  ResolvedSandbox,
  SandboxBackend,
  SandboxEnforcement,
  SandboxMode,
  SandboxNetworkWidening,
  SandboxUnavailable,
  ShellEnvOptions,
  WrappedCommand,
} from "@codepilot/contracts/sandbox.js";
export { SANDBOX_PROMPT_EXTRA_ROOTS_CAP } from "@codepilot/contracts/sandbox.js";
export type {
  LandlockLauncherCapabilityReport,
  WslEnvironmentProbe,
} from "./backend.js";
export {
  buildSandboxUnavailable,
  detectSandboxBackend,
  detectSandboxEnforcement,
  jobObjectLauncherPath,
  landlockLauncherCapabilities,
  landlockLauncherPath,
  parseWslEnvironmentProbe,
  provisionWinAclNetwork,
  proxyNetworkEnforcement,
  resetSandboxBackendCache,
  resetWinAclNetProvisionedCache,
  sandboxProxyPortRange,
  sandboxUnavailableHint,
  setWinAclNetProvisionedForTests,
  slirp4netnsPath,
  winAclNetProvisioned,
  wslEnvironmentProbe,
} from "./backend.js";
export { resolveHostPath, wslMountToHostPath } from "./pathUtils.js";
export type { NetworkUploadCheck } from "./policy.js";
export {
  addWritableRoot,
  assertPathAllowed,
  assertPathAllowedAsync,
  checkDangerousCommand,
  checkNetworkUpload,
  cloneSandbox,
  codepilotControlPaths,
  controlPathHit,
  defaultNetworkMode,
  formatSandboxPromptNote,
  gitMetadataWriteHit,
  isBroadWritableRoot,
  isCodepilotKeyConfigFile,
  isDotenvSecretFile,
  isInsideWorkingSet,
  isWriteOutsideSandbox,
  networkDenied,
  refreshGitProtectedSubpaths,
  resolveSandbox,
  SENSITIVE_READ_PATHS,
  SENSITIVE_READ_TOOL_PATHS,
  SENSITIVE_WRITE_PATHS,
  sensitivePathHit,
  sensitiveReadPathsForJail,
  widenSandboxForDenial,
  windowsIsmInWslHint,
  writableRootForTarget,
} from "./policy.js";
export {
  formatSandboxOffNote,
  formatShellEnvironment,
  shellEnvironmentNote,
} from "./shellEnvironment.js";
export {
  buildSeatbeltProfile,
  bwrapSensitiveMasks,
  modelShellEnv,
  shellEnvAllowed,
  shellQuote,
  winPathToWsl,
  wrapCommand,
} from "./wrap.js";
