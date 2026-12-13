// Write-path backpressure: the transport must propagate stream saturation to
// producers (drain-awaited writes) and close as unhealthy past a hard cap
// rather than buffering unbounded memory for a wedged client.

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { StdioTransport } from "../src/rpc.js";

function makeTransport() {
  const input = new PassThrough();
  const output = new PassThrough();
  // Tiny highWaterMark so saturation is reachable in-test without megabytes.
  const transport = new StdioTransport(
    input as unknown as NodeJS.ReadableStream,
    output as unknown as NodeJS.WriteStream,
  );
  return { input, output, transport };
}

describe("write backpressure", () => {
  it("resolves immediately when the stream is not saturated", async () => {
    const { output, transport } = makeTransport();
    output.resume(); // drain the passthrough continuously
    await expect(transport.write("hello\n")).resolves.toBeUndefined();
  });

  it("defers resolution while saturated and resumes after drain", async () => {
    const { output, transport } = makeTransport();
    // Not resuming: the PassThrough fills and write() signals saturation once
    // its internal buffer exceeds highWaterMark (16KiB default).
    const big = "x".repeat(64 * 1024) + "\n";
    let resolved = false;
    const p = transport.write(big).then(() => {
      resolved = true;
    });
    // Allow microtasks to settle — a saturated write must still be pending.
    await new Promise((r) => setTimeout(r, 20));
    const pendingWhileSaturated = !resolved;
    output.resume(); // start draining
    await p;
    expect(pendingWhileSaturated).toBe(true);
    expect(resolved).toBe(true);
  });

  it("hard cap: excessive buffered bytes close the transport and throw", async () => {
    const { transport } = makeTransport();
    // Never drain: force the pending-bytes accounting past the cap.
    const big = "x".repeat(16 * 1024 * 1024) + "\n";
    // First writes may complete their promises or not — the throw contract
    // matters, not individual resolution. Write past 32 MiB cumulative.
    let threw: Error | undefined;
    try {
      transport.write(big).catch(() => undefined);
      transport.write(big).catch(() => undefined);
      transport.write(big).catch(() => undefined);
    } catch (e) {
      threw = e as Error;
    }
    expect(threw?.message).toContain("hard cap");
  });
});


describe("stdio input bounds", () => {
  it("closes instead of retaining an unterminated oversized input line", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new StdioTransport(
      input as unknown as NodeJS.ReadableStream,
      output as unknown as NodeJS.WriteStream,
      { maxBufferedBytes: 128 },
    );

    const read = transport.readLine();
    input.write("x".repeat(256));
    await expect(read).resolves.toBeNull();
    await expect(transport.readLine()).resolves.toBeNull();
  });

  it("accounts for buffered bytes when complete lines are consumed", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new StdioTransport(
      input as unknown as NodeJS.ReadableStream,
      output as unknown as NodeJS.WriteStream,
      { maxBufferedBytes: 32 },
    );

    input.write('{"a":1}\n{"b":2}\n');
    await expect(transport.readLine()).resolves.toBe('{"a":1}');
    await expect(transport.readLine()).resolves.toBe('{"b":2}');

    const read = transport.readLine();
    input.write("x".repeat(64));
    await expect(read).resolves.toBeNull();
  });
});
