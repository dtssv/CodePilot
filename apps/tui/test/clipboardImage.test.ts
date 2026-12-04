import { describe, expect, it } from "vitest";
import { pickImageMimeType } from "../src/ui/clipboardImage.js";

describe("pickImageMimeType", () => {
  it("prefers png over other formats", () => {
    expect(pickImageMimeType(["image/jpeg", "image/png", "text/plain"])).toBe("image/png");
  });

  it("falls back through the preference order", () => {
    expect(pickImageMimeType(["image/gif", "image/webp"])).toBe("image/webp");
    expect(pickImageMimeType(["image/gif"])).toBe("image/gif");
  });

  it("ignores non-image types and parameters", () => {
    expect(pickImageMimeType(["text/plain", "image/png;charset=binary"])).toBe("image/png");
    expect(pickImageMimeType(["text/plain", "application/octet-stream"])).toBeNull();
  });

  it("returns null for empty or imageless lists", () => {
    expect(pickImageMimeType([])).toBeNull();
    expect(pickImageMimeType(["text/html"])).toBeNull();
  });
});
