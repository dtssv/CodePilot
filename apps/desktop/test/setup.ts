import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";

isolateTestHome("codepilot-desktop-home-");
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";
