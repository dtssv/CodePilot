import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROJECT_TRUST_COPY } from "@codepilot/ui-kit";
import { ProjectTrustBanner } from "../src/app/ProjectTrustBanner.js";

describe("ProjectTrustBanner", () => {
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
