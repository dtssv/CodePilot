import { describe, expect, it } from "vitest";
import { mediaTokenEstimate, IMAGE_TOKEN_ESTIMATE } from "@codepilot/context/tokens.js";
import { enforceMediaBudget, MAX_MEDIA_TOKENS_PER_MESSAGE } from "../src/agentMediaBudget.js";

function pdfWithPages(pages: number): string {
  // Crude but representative: one page object per page.
  const body = Array.from({ length: pages }, (_, _i) => `obj<</Type/Page/MediaBox[0 0 1 1]>>endobj`).join("\n");
  return Buffer.from(`%PDF-1.4\n${body}\n%%EOF`, "latin1").toString("base64");
}

describe("mediaTokenEstimate", () => {
  it("prices a plain image at the flat image estimate", () => {
    expect(mediaTokenEstimate("image/png", "AAAA")).toBe(IMAGE_TOKEN_ESTIMATE);
  });

  it("scales pdf cost with page count instead of the flat image estimate", () => {
    const onePage = mediaTokenEstimate("application/pdf", pdfWithPages(1));
    const tenPages = mediaTokenEstimate("application/pdf", pdfWithPages(10));
    expect(onePage).toBeGreaterThanOrEqual(IMAGE_TOKEN_ESTIMATE);
    expect(tenPages).toBeGreaterThan(onePage);
  });
});

describe("enforceMediaBudget", () => {
  const img = (kb: number) => ({
    mediaType: "image/png",
    base64: "A".repeat(kb),
  });

  it("keeps media within budget untouched", () => {
    const items = [{ content: "Loaded image a.png", images: [img(100)], name: "read_image" }];
    const out = enforceMediaBudget(items);
    expect(out[0]!.images).toHaveLength(1);
    expect(out[0]!.content).toBe("Loaded image a.png");
  });

  it("drops media over the per-turn token budget and says so honestly", () => {
    const over = Math.ceil(MAX_MEDIA_TOKENS_PER_MESSAGE / IMAGE_TOKEN_ESTIMATE) + 2;
    const items = [
      {
        content: "Loaded image big.png",
        images: Array.from({ length: over }, () => img(10)),
        name: "read_image",
      },
    ];
    const out = enforceMediaBudget(items);
    const kept = out[0]!.images?.length ?? 0;
    expect(kept).toBeLessThan(over);
    expect(out[0]!.content).toMatch(/media (was )?not attached|media omitted/i);
    expect(out[0]!.content).toContain("big.png");
    expect(out[0]!.content).toMatch(/re-read|read_image/);
  });

  it("display-only media never consumes the wire budget", () => {
    const over = Math.ceil(MAX_MEDIA_TOKENS_PER_MESSAGE / IMAGE_TOKEN_ESTIMATE) + 5;
    const items = [
      {
        content: "Generated image saved to out.png",
        images: Array.from({ length: over }, () => ({
          mediaType: "image/png",
          base64: "AAAA",
          displayOnly: true,
        })),
        name: "image_gen",
      },
    ];
    const out = enforceMediaBudget(items);
    expect(out[0]!.images).toHaveLength(over);
    expect(out[0]!.content).not.toMatch(/media omitted|not attached/i);
  });

  it("spreads the budget across results in call order", () => {
    const items = [
      {
        content: "Loaded image one.png",
        images: [img(10), img(10)],
        name: "read_image",
      },
      {
        content: "Loaded image two.png",
        images: [img(10), img(10)],
        name: "read_image",
      },
    ];
    const out = enforceMediaBudget(items, IMAGE_TOKEN_ESTIMATE * 3);
    const total = (out[0]!.images?.length ?? 0) + (out[1]!.images?.length ?? 0);
    expect(total).toBe(3);
    expect(out[1]!.content).toMatch(/media omitted|not attached/i);
  });
});
