// PDF document input: read_image accepts PDFs as document attachments, the
// transcript conversion routes them to document blocks (not vision input),
// and each provider translates to its native document part.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readImageTool } from "@codepilot/tools/readImage.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { buildOpenAIMessages, buildResponsesInput } from "@codepilot/providers/openai.js";
import { toGeminiContents } from "@codepilot/providers/gemini.js";
import { toAnthropicMessage } from "@codepilot/providers/anthropicWire.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-pdf-"));
  dirs.push(d);
  return d;
}

function toolCtx(cwd: string): ToolContext {
  return { cwd, sessionId: "t", config: {} } as unknown as ToolContext;
}

const PDF_BYTES = Buffer.from("%PDF-1.4 fake content for tests\n%%EOF");

describe("read_image PDF acceptance", () => {
  it("loads a .pdf as a document attachment without downsampling", async () => {
    const root = workspace();
    writeFileSync(join(root, "spec.pdf"), PDF_BYTES);
    const result = await readImageTool.execute({ path: "spec.pdf" }, toolCtx(root));
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("document block");
    expect(result.images).toHaveLength(1);
    expect(result.images![0]).toMatchObject({
      mediaType: "application/pdf",
      fileName: "spec.pdf",
      base64: PDF_BYTES.toString("base64"),
    });
  });

  it("detects PDF magic bytes behind an odd extension", async () => {
    const root = workspace();
    writeFileSync(join(root, "download.bin"), PDF_BYTES);
    const result = await readImageTool.execute({ path: "download.bin" }, toolCtx(root));
    expect(result.isError).toBeFalsy();
    expect(result.images![0]!.mediaType).toBe("application/pdf");
  });

  it("refuses oversized PDFs honestly", async () => {
    const root = workspace();
    const big = Buffer.concat([PDF_BYTES, Buffer.alloc(21 * 1024 * 1024, 0x41)]);
    writeFileSync(join(root, "big.pdf"), big);
    const result = await readImageTool.execute({ path: "big.pdf" }, toolCtx(root));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/limit/);
  });

  it("still refuses genuinely unsupported formats", async () => {
    const root = workspace();
    writeFileSync(join(root, "notes.txt"), "plain text");
    const result = await readImageTool.execute({ path: "notes.txt" }, toolCtx(root));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/unsupported format/);
  });
});

describe("transcript conversion", () => {
  it("routes pdf attachments to document blocks, images to vision blocks", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "read these" }],
        images: [
          { mediaType: "application/pdf", base64: "UERG", fileName: "a.pdf" },
          { mediaType: "image/png", base64: "AAAA" },
        ],
      },
    ];
    const msgs = compactTranscriptToProviderMessages(events, "");
    expect(msgs[0]!.content).toEqual([
      { type: "text", text: "read these" },
      {
        type: "document",
        mediaType: "application/pdf",
        base64: "UERG",
        fileName: "a.pdf",
      },
      { type: "image", mediaType: "image/png", base64: "AAAA" },
    ]);
  });
});

const pdfMessage: ProviderMessage = {
  role: "user",
  content: [
    { type: "text", text: "summarize" },
    {
      type: "document",
      mediaType: "application/pdf",
      base64: "UERG",
      fileName: "spec.pdf",
    },
  ],
};

describe("provider translation", () => {
  it("anthropic emits a document content block", () => {
    const out = toAnthropicMessage(pdfMessage) as {
      content: Array<Record<string, unknown>>;
    };
    const doc = out.content.find((c) => c.type === "document") as {
      source: Record<string, unknown>;
    };
    expect(doc).toBeDefined();
    expect(doc.source).toMatchObject({
      type: "base64",
      media_type: "application/pdf",
      data: "UERG",
    });
  });

  it("gemini emits inlineData with the pdf mime type", () => {
    const out = toGeminiContents([pdfMessage]) as Array<{
      parts: Array<Record<string, unknown>>;
    }>;
    const inline = out[0]!.parts.find((p) => p.inlineData) as {
      inlineData: Record<string, unknown>;
    };
    expect(inline.inlineData).toMatchObject({
      mimeType: "application/pdf",
      data: "UERG",
    });
  });

  it("openai chat dialect emits a file content part", () => {
    const out = buildOpenAIMessages(undefined, [pdfMessage]) as Array<{
      content: Array<Record<string, unknown>>;
    }>;
    const user = out.find((m) => Array.isArray(m.content));
    const file = (user!.content as Array<Record<string, unknown>>).find((c) => c.type === "file") as {
      file: Record<string, unknown>;
    };
    expect(file).toBeDefined();
    expect(file.file.filename).toBe("spec.pdf");
    expect(String(file.file.file_data)).toContain("data:application/pdf;base64,UERG");
  });

  it("openai responses dialect emits input_file", () => {
    const out = buildResponsesInput([pdfMessage]) as Array<{
      content: Array<Record<string, unknown>>;
    }>;
    const flat = JSON.stringify(out);
    expect(flat).toContain('"type":"input_file"');
    expect(flat).toContain("data:application/pdf;base64,UERG");
  });
});

describe("read_file PDF pass-through", () => {
  it("attaches pdfs as documents instead of refusing binary content", async () => {
    const { readFileTool } = await import("@codepilot/tools/readFile.js");
    const root = workspace();
    writeFileSync(join(root, "paper.pdf"), PDF_BYTES);
    const result = await readFileTool.execute({ path: "paper.pdf" }, toolCtx(root));
    expect(result.isError).toBeFalsy();
    expect(result.images?.[0]).toMatchObject({
      mediaType: "application/pdf",
      fileName: "paper.pdf",
    });
  });

  it("keeps non-pdf binary files on the honest refusal path", async () => {
    const { readFileTool } = await import("@codepilot/tools/readFile.js");
    const root = workspace();
    writeFileSync(join(root, "blob.bin"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]), Buffer.alloc(2048, 1)]));
    const result = await readFileTool.execute({ path: "blob.bin" }, toolCtx(root));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/binary file/);
  });
});
