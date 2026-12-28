// The isolated plugin worker refuses to start unless a filesystem-enforcing
// OS sandbox backend is available (fail-closed). Hosts without one — such as
// Windows runners without the jobobject helper or a WSL bwrap distro — cannot
// exercise the worker, so tests that spawn it self-skip there.
import { detectSandboxBackend } from "@codepilot/sandbox/backend.js";
import { filesystemEnforced } from "@codepilot/sandbox/capabilityMatrix.js";

export const isolatedWorkerSandboxAvailable = filesystemEnforced(detectSandboxBackend());
