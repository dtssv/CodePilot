// Moved to @codepilot/filechange so the protocol server can compute the
// authoritative touched-files ledger with the same logic. This shim keeps
// the existing import surface stable.
export * from "@codepilot/filechange/fileChange.js";
