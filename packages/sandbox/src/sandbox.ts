// Re-export barrel — keep `from "./sandbox/sandbox.js"` stable.

export type { LandlockLauncherCapabilityReport, WslEnvironmentProbe } from "./backend.js";
export {
  buildSandboxUnavailable,
  detectSandboxBackend,
  detectSandboxEnforcement,
  jobObjectLauncherPath,
  landlockLauncherCapabilities,
  landlockLauncherPath,
  parseWslEnvironmentProbe,
  proxyNetworkEnforcement,
  resetSandboxBackendCache,
  resetWinAclNetProvisionedCache,
  setWinAclNetProvisionedForTests,
  sandboxProxyPortRange,
  sandboxUnavailableHint,
  slirp4netnsPath,
  winAclNetProvisioned,
  wslEnvironmentProbe,
} from "./backend.js";
export type { NetworkUploadCheck } from "./policy.js";
export {
  addWritableRoot,
  assertPathAllowed,
  assertPathAllowedAsync,
  checkDangerousCommand,
  checkNetworkUpload,
  cloneSandbox,
  codepilotControlPaths,
  defaultNetworkMode,
  formatSandboxPromptNote,
  gitMetadataWriteHit,
  isCodepilotKeyConfigFile,
  isDotenvSecretFile,
  isInsideWorkingSet,
  isWriteOutsideSandbox,
  looksLikeSandboxNetworkDenial,
  looksLikeSandboxWriteDenial,
  networkDenied,
  refreshGitProtectedSubpaths,
  resolveSandbox,
  SENSITIVE_READ_PATHS,
  SENSITIVE_READ_TOOL_PATHS,
  SENSITIVE_WRITE_PATHS,
  sensitivePathHit,
  sensitiveReadPathsForJail,
  windowsIsmInWslHint,
  writableRootForTarget,
} from "./policy.js";
export type {
  DangerCheck,
  PathCheckResult,
  ResolvedSandbox,
  SandboxBackend,
  SandboxEnforcement,
  SandboxMode,
  SandboxUnavailable,
  ShellEnvOptions,
  WrappedCommand,
} from "@codepilot/contracts/sandbox.js";
export { SANDBOX_PROMPT_EXTRA_ROOTS_CAP } from "@codepilot/contracts/sandbox.js";

export {
  buildSeatbeltProfile,
  bwrapSensitiveMasks,
  modelShellEnv,
  shellEnvAllowed,
  shellQuote,
  winPathToWsl,
  wrapCommand,
} from "./wrap.js";
export { formatSandboxOffNote, formatShellEnvironment, shellEnvironmentNote } from "./shellEnvironment.js";
