// Prompt-attached images are sized for vision at admission — one posture for
// idle, steering and follow-up turns: oversized pixels cost tokens without
// adding model-usable information, and the resized copy is what both the wire
// and the transcript keep. Failures never drop the original attachment.

import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { downsamplePromptImages } from "../src/session/promptImages.js";
import { probeImageDimensions, IMAGE_MAX_DIMENSION } from "@codepilot/tools/imageDownsample.js";
import type { ImageAttachment } from "../src/types.js";

// Minimal CRC32 (PNG chunk integrity) — zlib.crc32 is too new to assume.
function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Solid-colour RGB PNG at the requested size — valid enough for sips/magick. */
function makePng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const row = Buffer.alloc(1 + width * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function attachment(buf: Buffer): ImageAttachment {
  return { mediaType: "image/png", base64: buf.toString("base64") } as unknown as ImageAttachment;
}

const hasHostTool =
  process.platform === "darwin" ||
  spawnSync("magick", ["-version"], { stdio: "ignore" }).status === 0 ||
  spawnSync("convert", ["-version"], { stdio: "ignore" }).status === 0;

describe("downsamplePromptImages", () => {
  it("passes small images through untouched", async () => {
    const small = makePng(40, 30);
    const img = attachment(small);
    const [out] = await downsamplePromptImages([img]);
    expect(out).toBe(img);
  });

  it("keeps the original when the bytes are not a readable image", async () => {
    const broken = attachment(Buffer.from("definitely not an image"));
    const [out] = await downsamplePromptImages([broken]);
    // Never dropped, never mutated into something worse.
    expect(out?.base64).toBe(broken.base64);
  });

  it.skipIf(!hasHostTool)("shrinks oversized dimensions below the vision cap", async () => {
    const big = makePng(IMAGE_MAX_DIMENSION + 400, IMAGE_MAX_DIMENSION + 100);
    const before = probeImageDimensions(big);
    expect(before && Math.max(before.width, before.height)).toBeGreaterThan(IMAGE_MAX_DIMENSION);
    const [out] = await downsamplePromptImages([attachment(big)]);
    expect(out).toBeDefined();
    const after = probeImageDimensions(Buffer.from(out!.base64, "base64"));
    expect(after).not.toBeNull();
    expect(Math.max(after!.width, after!.height)).toBeLessThanOrEqual(IMAGE_MAX_DIMENSION);
    // Aspect ratio survives the scale.
    expect(Math.round((after!.width / after!.height) * 100)).toBe(
      Math.round(((IMAGE_MAX_DIMENSION + 400) / (IMAGE_MAX_DIMENSION + 100)) * 100),
    );
  });

  it.skipIf(!hasHostTool)("reports the real media type after conversion", async () => {
    const big = makePng(IMAGE_MAX_DIMENSION + 200, IMAGE_MAX_DIMENSION + 200);
    const [out] = await downsamplePromptImages([attachment(big)]);
    expect(out!.mediaType).toMatch(/^image\//);
  });
});
