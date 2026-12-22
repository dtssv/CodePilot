import { beforeEach } from "vitest";
import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";
import * as vscodeMock from "./__mocks__/vscode.js";

isolateTestHome("codepilot-vscode-home-");

// Reset the vscode mock's mutable state before every test so suites stay
// independent even though they share one module instance.
beforeEach(() => {
  vscodeMock.__resetAll();
});
