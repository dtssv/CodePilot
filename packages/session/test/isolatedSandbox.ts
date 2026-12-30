// The isolated plugin worker refuses to start unless a filesystem-enforcing
// OS sandbox backend is available (fail-closed). On Windows, wsl-bwrap cannot
// execute the host node.exe worker, so treat it as unavailable rather than
// letting worker tests start a process that immediately exits.
import { detectSandboxBackend } from "@codepilot/sandbox/backend.js";
import { filesystemEnforced } from "@codepilot/sandbox/capabilityMatrix.js";

const backend = detectSandboxBackend();
export const isolatedWorkerSandboxAvailable =
  filesystemEnforced(backend) && !(process.platform === "win32" && backend === "wsl-bwrap");
