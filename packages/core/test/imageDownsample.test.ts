import { describe, expect, it } from "vitest";
import { probeImageDimensions, mediaTypeForImageBuffer, IMAGE_MAX_DIMENSION } from "@codepilot/tools/imageDownsample.js";

/** Minimal 1×1 PNG. */
function tinyPng(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
}

describe("probeImageDimensions", () => {
  it("reads PNG IHDR", () => {
    const d = probeImageDimensions(tinyPng());
    expect(d).toEqual({ width: 1, height: 1 });
  });

  it("returns null for non-images", () => {
    expect(probeImageDimensions(Buffer.from("not an image"))).toBeNull();
  });
  it("reads GIF logical screen dimensions", () => {
    const gif = Buffer.alloc(16);
    gif.write("GIF89a", 0, "ascii");
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(480, 8);
    expect(probeImageDimensions(gif)).toEqual({ width: 640, height: 480 });
  });

  it("scans JPEG frame markers", () => {
    const jpeg = Buffer.alloc(32);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[2] = 0xff;
    jpeg[3] = 0xc0;
    jpeg.writeUInt16BE(17, 4);
    jpeg.writeUInt16BE(480, 7);
    jpeg.writeUInt16BE(640, 9);
    expect(probeImageDimensions(jpeg)).toEqual({ width: 640, height: 480 });
  });

  it("reads WebP VP8X and VP8 dimensions", () => {
    const vp8x = Buffer.alloc(30);
    vp8x.write("RIFF", 0, "ascii");
    vp8x.write("WEBP", 8, "ascii");
    vp8x.write("VP8X", 12, "ascii");
    vp8x[24] = 99;
    vp8x[27] = 49;
    expect(probeImageDimensions(vp8x)).toEqual({ width: 100, height: 50 });

    const vp8 = Buffer.alloc(30);
    vp8.write("RIFF", 0, "ascii");
    vp8.write("WEBP", 8, "ascii");
    vp8.write("VP8 ", 12, "ascii");
    vp8.writeUInt16LE(640, 26);
    vp8.writeUInt16LE(480, 28);
    expect(probeImageDimensions(vp8)).toEqual({ width: 640, height: 480 });
  });

});


describe("mediaTypeForImageBuffer", () => {
  it("sniffs supported image magic and preserves fallback for unknown bytes", () => {
    expect(mediaTypeForImageBuffer(tinyPng(), "application/octet-stream")).toBe("image/png");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    expect(mediaTypeForImageBuffer(jpeg, "application/octet-stream")).toBe("image/jpeg");
    const gif = Buffer.from("GIF89a", "ascii");
    expect(mediaTypeForImageBuffer(gif, "application/octet-stream")).toBe("image/gif");
    const webp = Buffer.alloc(12);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    expect(mediaTypeForImageBuffer(webp, "application/octet-stream")).toBe("image/webp");
    expect(mediaTypeForImageBuffer(Buffer.from("plain"), "text/plain")).toBe("text/plain");
  });
});

describe("IMAGE_MAX_DIMENSION", () => {
  it("matches prior sips -Z guidance", () => {
    expect(IMAGE_MAX_DIMENSION).toBe(2000);
  });
});
