import { describe, expect, it } from "vitest";
import { mapMcpToolContent } from "../src/mcpResultContent.js";

describe("mapMcpToolContent", () => {
  it("moves image and audio bytes onto media channels", () => {
    const mapped = mapMcpToolContent([
      { type: "text", text: "see attached" },
      { type: "image", data: "aaa", mimeType: "image/png" },
      { type: "audio", data: "bbb", mimeType: "audio/wav" },
    ]);
    expect(mapped.content).toBe("see attached\n[image image/png]\n[audio audio/wav]");
    expect(mapped.images).toEqual([{ mediaType: "image/png", base64: "aaa" }]);
    expect(mapped.audio).toEqual([{ mediaType: "audio/wav", base64: "bbb" }]);
    expect(mapped.content).not.toContain("aaa");
    expect(mapped.content).not.toContain("bbb");
  });

  it("keeps resource links as URIs instead of dumping JSON", () => {
    const mapped = mapMcpToolContent([
      {
        type: "resource_link",
        uri: "file:///tmp/a.txt",
        name: "a.txt",
        mimeType: "text/plain",
      },
    ]);
    expect(mapped.content).toBe("[resource file:///tmp/a.txt] a.txt · text/plain");
    expect(mapped.images).toEqual([]);
    expect(mapped.audio).toEqual([]);
  });

  it("renders resource_link variants as readable text labels", () => {
    const mapped = mapMcpToolContent([
      { type: "resource_link", uri: "file:///tmp/a.txt", name: "a.txt" },
      { type: "resource_link", uri: "mcp://resource/7", mimeType: "application/json" },
      { type: "resource_link", uri: "https://example.com/doc.pdf" },
    ]);
    expect(mapped.content).toBe(
      ["[resource file:///tmp/a.txt] a.txt", "[resource mcp://resource/7] application/json", "[resource https://example.com/doc.pdf]"].join("\n"),
    );
    expect(mapped.images).toEqual([]);
    expect(mapped.audio).toEqual([]);
  });

  it("keeps non-media resource blobs as a URI marker instead of inlining base64", () => {
    const mapped = mapMcpToolContent([
      {
        type: "resource",
        resource: { uri: "mcp://blob", mimeType: "application/octet-stream", blob: "ZZZ" },
      },
    ]);
    expect(mapped.content).toBe("[resource mcp://blob]");
    expect(mapped.content).not.toContain("ZZZ");
    expect(mapped.images).toEqual([]);
    expect(mapped.audio).toEqual([]);
  });

  it("extracts image blobs embedded in a resource", () => {
    const mapped = mapMcpToolContent([
      {
        type: "resource",
        resource: { uri: "mcp://img", mimeType: "image/jpeg", blob: "ccc" },
      },
    ]);
    expect(mapped.images).toEqual([{ mediaType: "image/jpeg", base64: "ccc" }]);
    expect(mapped.content).toContain("[image image/jpeg]");
    expect(mapped.content).not.toContain("ccc");
  });
});
