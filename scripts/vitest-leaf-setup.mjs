import { isolateTestHome } from "./isolate-test-home.mjs";

// Leaf tests exercise capability mechanics in throwaway homes. Trust-gate
// semantics themselves remain testable by deleting/overriding this variable in
// the specific test file, mirroring the core suite's setup contract.
isolateTestHome("codepilot-leaf-home-");
process.env.CODEPILOT_PROJECT_TRUST = "always";
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";