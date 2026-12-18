// fetchWithRetry: status-based retry with the x-should-retry override.
// The explicit directive wins over the status heuristic in both directions.

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry, shouldRetryHeader } from "@codepilot/providers/retry.js";
import { streamWithBodyRetry } from "@codepilot/providers/streamRetry.js";

function res(status: number, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : "body", { status, headers });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("shouldRetryHeader", () => {
  it("parses true/false and ignores everything else", () => {
    expect(shouldRetryHeader(res(200, { "x-should-retry": "true" }))).toBe(true);
    expect(shouldRetryHeader(res(200, { "x-should-retry": "false" }))).toBe(false);
    expect(shouldRetryHeader(res(200, { "x-should-retry": "maybe" }))).toBeNull();
    expect(shouldRetryHeader(res(200, {}))).toBeNull();
  });
});

describe("fetchWithRetry — x-should-retry", () => {
  it("does not retry a 503 that carries x-should-retry: false", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch" as never)
      .mockResolvedValue(res(503, { "x-should-retry": "false" }) as never);
    const onRetry = vi.fn();
    const out = await fetchWithRetry("http://x", {}, { maxRetries: 3, baseDelayMs: 1, onRetry });
    expect(out.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no retry
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("retries a normally non-retryable status when x-should-retry: true", async () => {
    let call = 0;
    vi.spyOn(globalThis, "fetch" as never).mockImplementation((async () => {
      call++;
      // 400 is not in the retryable set, but the directive forces a retry;
      // the second response succeeds.
      return call === 1 ? res(400, { "x-should-retry": "true" }) : res(200);
    }) as never);
    const out = await fetchWithRetry("http://x", {}, { maxRetries: 3, baseDelayMs: 1 });
    expect(out.status).toBe(200);
    expect(call).toBe(2);
  });

  it("retries a 429 by status when no directive is present, then returns ok", async () => {
    let call = 0;
    vi.spyOn(globalThis, "fetch" as never).mockImplementation((async () => {
      call++;
      return call === 1 ? res(429) : res(200);
    }) as never);
    const out = await fetchWithRetry("http://x", {}, { maxRetries: 3, baseDelayMs: 1 });
    expect(out.status).toBe(200);
    expect(call).toBe(2);
  });

  it("stops at a deterministic 400 with no directive (no retry)", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch" as never)
      .mockResolvedValue(res(400) as never);
    const out = await fetchWithRetry("http://x", {}, { maxRetries: 3, baseDelayMs: 1 });
    expect(out.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


describe("streamWithBodyRetry terminal HTTP errors", () => {
  it("carries Retry-After metadata on the error event", async () => {
    const events = [];
    for await (const ev of streamWithBodyRetry(
      async () => res(429, { "retry-after": "2" }),
      async function* () {},
      { label: "OpenAI", isTransient: () => false },
    )) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "error" });
    expect(events[0].retryAfterMs).toBeGreaterThan(1_900);
    expect(events[0].retryAfterMs).toBeLessThanOrEqual(2_000);
  });
});

// Segmented retry budgets: unreachable-network failures have
// their own pool and must not consume the general retry count; timeouts cap
// low; general failures consume the general budget as before.
describe("segmented retry budgets", () => {
  function failingFetch(err: Error, times: number) {
    let calls = 0;
    const fn = async () => {
      calls++;
      if (calls <= times) throw err;
      return new Response("ok", { status: 200 });
    };
    return { fn: fn as typeof fetch, calls: () => calls };
  }

  it("unreachable errors retry beyond the general budget without consuming it", async () => {
    vi.useFakeTimers();
    try {
      const { fn } = failingFetch(new Error("fetch failed: ENETUNREACH"), 3);
      const p = fetchWithRetry("http://x", {}, { maxRetries: 1, baseDelayMs: 1, fetch: fn });
      await vi.advanceTimersByTimeAsync(300_000);
      const res = await p;
      expect(res.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unreachable retries eventually exhaust their own pool", async () => {
    vi.useFakeTimers();
    try {
      const { fn } = failingFetch(new Error("ENOTFOUND"), 99);
      const p = fetchWithRetry("http://x", {}, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2, fetch: fn });
      const assertion = expect(p).rejects.toThrow("ENOTFOUND");
      await vi.advanceTimersByTimeAsync(2_000_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeout errors cap at 3 retries even with general budget left", async () => {
    const { fn, calls } = failingFetch(new Error("request timed out"), 99);
    await expect(
      fetchWithRetry("http://x", {}, { maxRetries: 5, baseDelayMs: 1, fetch: fn }),
    ).rejects.toThrow("timed out");
    expect(calls()).toBe(4); // initial + 3 timeout retries
  });

  it("general network errors still consume the general budget", async () => {
    const { fn, calls } = failingFetch(new Error("socket hang up"), 99);
    await expect(
      fetchWithRetry("http://x", {}, { maxRetries: 2, baseDelayMs: 1, fetch: fn }),
    ).rejects.toThrow("socket hang up");
    expect(calls()).toBe(3); // initial + 2 general retries
  });

  it("classifyTransportFailure sorts errno/timeout/general", async () => {
    const { classifyTransportFailure } = await import("@codepilot/providers/failure.js");
    expect(classifyTransportFailure("connect ENOTFOUND proxy.local")).toBe("unreachable");
    expect(classifyTransportFailure("read EHOSTUNREACH")).toBe("unreachable");
    expect(classifyTransportFailure("ETIMEDOUT")).toBe("timeout");
    expect(classifyTransportFailure("The request timed out")).toBe("timeout");
    expect(classifyTransportFailure("stream ended unexpectedly")).toBe("general");
    expect(classifyTransportFailure("socket hang up")).toBe("general");
  });

  it("streamWithBodyRetry: unreachable stream errors do not burn general attempts", async () => {
    vi.useFakeTimers();
    try {
      let fetches = 0;
      const fetchOnce = async () => {
        fetches++;
        return new Response("data: x\n\n", { status: 200 });
      };
      const isTransient = (m: string) => m.includes("ENETUNREACH") || m.includes("stream ended");
      const consume = (_res: Response) =>
        // biome-ignore lint/correctness/useYield: the mock fails on the first read, before any chunk
        (async function* (): AsyncGenerator<any> {
          throw new Error("read ENETUNREACH");
          yield undefined;
        })();
      const events: any[] = [];
      const run = (async () => {
        for await (const ev of streamWithBodyRetry(fetchOnce as any, consume as any, {
          label: "T",
          isTransient,
          maxAttempts: 2,
        })) {
          events.push(ev);
        }
      })();
      await vi.advanceTimersByTimeAsync(2_000_000);
      await run;
      // General budget of 2 attempts would give up at 2 fetches; unreachable pool
      // (10 retries) means many more fetches before the error surfaces.
      expect(fetches).toBe(11); // initial + 10 unreachable retries
      expect(events.at(-1).kind).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });
});
