import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROJECT_TRUST_COPY } from "@codepilot/ui-kit";
import { ProjectTrustBanner, shouldAutoTrustProject } from "../src/app/ProjectTrustBanner.js";

describe("ProjectTrustBanner", () => {
  it("auto-trusts only an undecided desktop project that carries trust-gated files", () => {
    expect(shouldAutoTrustProject({ trusted: false, undecided: true, resourcesPresent: true }, true)).toBe(true);
    expect(shouldAutoTrustProject({ trusted: false, undecided: true, resourcesPresent: true }, false)).toBe(false);
    expect(shouldAutoTrustProject({ trusted: false, undecided: false, resourcesPresent: true }, true)).toBe(false);
    expect(shouldAutoTrustProject({ trusted: true, undecided: false, resourcesPresent: true }, true)).toBe(false);
    expect(shouldAutoTrustProject({ trusted: false, undecided: true, resourcesPresent: false }, true)).toBe(false);
    expect(shouldAutoTrustProject(undefined, true)).toBe(false);
  });

  it("stays hidden until the trust state is known", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProjectTrustBanner, {
        cp: {
          state: { cwd: "/repo", connection: "connected", sessionId: "s" },
          client: {
            workspaceTrust: async () => ({
              trusted: false,
              undecided: true,
              resourcesPresent: true,
            }),
          },
        } as never,
      }),
    );
    expect(html).toBe("");
    expect(PROJECT_TRUST_COPY.question).toBe("Trust this project?");
  });
});
