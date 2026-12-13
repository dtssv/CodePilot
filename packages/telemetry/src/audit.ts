// Structured audit log. Records tool calls, outcomes and errors as
// append-only JSONL under `~/.codepilot/audit/<YYYY-MM-DD>.jsonl`.
// Driven by the session event stream so it captures every call; inputs/outputs
// are redacted through the secret floor. Implementation split by concept:
// auditChain (file format), auditLogger (writer), auditVerify (verification).

export * from "./auditChain.js";
export * from "./auditLogger.js";
export * from "./auditVerify.js";
