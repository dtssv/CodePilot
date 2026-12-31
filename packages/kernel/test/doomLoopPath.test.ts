import {
  DedupCache,
  DoomLoopDetector,
  PATH_OVERLAP_THRESHOLD,
  PATH_WARN_THRESHOLD,
  pathKey,
  REFUSE_THRESHOLD,
  readWindow,
  SEQ_REPEAT,
  SEQ_WINDOW,
  WARN_THRESHOLD,
  windowOverlapFraction,
} from "@codepilot/kernel/doomLoop.js";
import { describe, expect, it } from "vitest";

// Layer 1 — exact (tool, input) repetition. This is the ONLY layer that
// hard-denies (refuse) on a count. Because a refusal stops real work, the
// threshold boundary and the "exact input only" scope are worth pinning
// precisely.
describe("DoomLoopDetector layer 1 (exact repetition)", () => {
  it(`warns at WARN_THRESHOLD (${WARN_THRESHOLD}) and refuses at REFUSE_THRESHOLD (${REFUSE_THRESHOLD})`, () => {
    const d = new DoomLoopDetector();
    const call = () => d.check("bash", { command: "ls" });
    const seen: Array<{ warn: boolean; refuse: boolean }> = [];
    for (let i = 1; i <= REFUSE_THRESHOLD; i++) {
      const r = call();
      seen.push({ warn: r.warn, refuse: r.refuse });
    }
    // Calls 1..WARN_THRESHOLD-1: clean. Call WARN_THRESHOLD: warn (still runs).
    // Call REFUSE_THRESHOLD: refuse (do not run).
    expect(seen[WARN_THRESHOLD - 2]).toMatchObject({
      warn: false,
      refuse: false,
    });
    expect(seen[WARN_THRESHOLD - 1]).toMatchObject({
      warn: true,
      refuse: false,
    });
    expect(seen[REFUSE_THRESHOLD - 1]).toMatchObject({ refuse: true });
  });

  it("holds a warning for the step arbiter and consumes it once", () => {
    const d = new DoomLoopDetector();
    d.noteWarning("doom_loop warning: stop");
    expect(d.takeWarning()).toBe("doom_loop warning: stop");
    expect(d.takeWarning()).toBeUndefined();
  });

  it("counts only EXACT input: a different argument resets the signature", () => {
    const d = new DoomLoopDetector();
    // Four bash calls, each a distinct command — never a loop.
    for (let i = 0; i < REFUSE_THRESHOLD + 2; i++) {
      const r = d.check("bash", { command: `echo ${i}` });
      expect(r.refuse).toBe(false);
      expect(r.warn).toBe(false);
    }
  });

  it("the refuse message tells the model to change approach (has reverse feedback)", () => {
    const d = new DoomLoopDetector();
    let msg = "";
    for (let i = 0; i < REFUSE_THRESHOLD; i++) msg = d.check("grep", { pattern: "x" }).message;
    // Unlike the text-degeneration hard stop (no feedback), a doom-loop refusal
    // is surfaced to the model with guidance so it can recover, not just halt.
    expect(msg).toMatch(/different approach|STOP|ask the user/i);
  });
});

// Layer 2 — rotating-batch (sequence) loop: the model re-issues a whole batch
// of distinct calls it already made. Each call's input differs (so layer 1
// never fires), but the SEQUENCE repeats.
describe("DoomLoopDetector layer 2 (rotating sequence)", () => {
  it("refuses when a batch of recent signatures repeats an earlier batch", () => {
    const d = new DoomLoopDetector();
    // A batch of SEQ_WINDOW distinct calls, issued twice back-to-back. The
    // second pass re-walks the same signatures → rotating loop.
    const batch = Array.from({ length: SEQ_WINDOW }, (_, i) => ({
      command: `step-${i}`,
    }));
    let everRefused = false;
    for (let pass = 0; pass < 2; pass++) {
      for (const input of batch) {
        const r = d.check("bash", input);
        everRefused = everRefused || r.refuse;
      }
    }
    expect(everRefused).toBe(true);
    expect(SEQ_REPEAT).toBeLessThanOrEqual(SEQ_WINDOW);
  });

  it("does not fire on a non-repeating stream of distinct calls", () => {
    const d = new DoomLoopDetector();
    let everRefused = false;
    for (let i = 0; i < SEQ_WINDOW * 3; i++) {
      const r = d.check("bash", { command: `unique-${i}` });
      everRefused = everRefused || r.refuse;
    }
    expect(everRefused).toBe(false);
  });
});

describe("pathKey", () => {
  it("keys read_file by path, ignoring windows", () => {
    expect(pathKey("read_file", { path: "src/a.ts", startLine: 0, maxLines: 50 })).toBe("read_file::path:src/a.ts");
    expect(pathKey("read_file", { path: "./src/a.ts" })).toBe("read_file::path:src/a.ts");
    expect(pathKey("grep", { pattern: "x", path: "src" })).toBeNull();
  });
});

describe("readWindow / windowOverlapFraction", () => {
  it("treats a whole-file read as covering everything", () => {
    const w = readWindow({ path: "f.ts" });
    expect(w).toEqual({ from: 1, to: Number.MAX_SAFE_INTEGER });
  });
  it("maps 0-based startLine to a 1-based window", () => {
    expect(readWindow({ path: "f.ts", startLine: 100, maxLines: 50 })).toEqual({
      from: 101,
      to: 150,
    });
  });
  it("scores non-overlapping windows as 0 and identical as 1", () => {
    expect(windowOverlapFraction({ from: 1, to: 100 }, { from: 101, to: 200 })).toBe(0);
    expect(windowOverlapFraction({ from: 1, to: 100 }, { from: 1, to: 100 })).toBe(1);
  });
  it("scores a half-overlap near 0.5", () => {
    const f = windowOverlapFraction({ from: 50, to: 149 }, { from: 1, to: 100 });
    expect(f).toBeGreaterThan(0.4);
    expect(f).toBeLessThan(0.6);
  });
});

describe("DoomLoopDetector path aggregation", () => {
  it("never warns or refuses ADVANCING (paging) reads of the same file", () => {
    // The real-world false positive: reading lines 1-500, 500-1000, 1000-1500…
    // of a large file. Each window is a fresh region (progress), so the path
    // budget resets every time — no warning, and crucially never a refusal.
    const d = new DoomLoopDetector();
    for (let i = 0; i < 10; i++) {
      const r = d.check("read_file", {
        path: "big.ts",
        startLine: i * 500,
        maxLines: 500,
      });
      expect(r.refuse).toBe(false);
      expect(r.warn).toBe(false);
    }
  });

  it("warns (but never refuses) repeated OVERLAPPING re-reads of the same region", () => {
    const d = new DoomLoopDetector();
    // Overlapping-but-not-identical windows (the real spiral: the model nudges
    // the window but keeps re-reading ground it already has). Distinct inputs
    // so layer-1 exact-signature detection doesn't fire — this exercises the
    // path-overlap layer specifically.
    let lastWarn = false;
    let everRefused = false;
    for (let i = 0; i < PATH_WARN_THRESHOLD + 2; i++) {
      const r = d.check("read_file", {
        path: "f.ts",
        startLine: i,
        maxLines: 100,
      });
      lastWarn = r.warn;
      everRefused = everRefused || r.refuse;
    }
    expect(lastWarn).toBe(true); // eventually warns
    expect(everRefused).toBe(false); // but NEVER hard-denies a read
    const last = d.check("read_file", {
      path: "f.ts",
      startLine: 20,
      maxLines: 100,
    });
    expect(last.message).toMatch(/OVERLAPPING|already have|different range/i);
  });

  it("a fresh region resets the overlap budget mid-stream", () => {
    const d = new DoomLoopDetector();
    // Overlapping-but-distinct windows build up the overlap budget…
    for (let i = 0; i < PATH_WARN_THRESHOLD + 1; i++) d.check("read_file", { path: "f.ts", startLine: i, maxLines: 100 });
    // …then read a totally different region → budget resets, no warning.
    const fresh = d.check("read_file", {
      path: "f.ts",
      startLine: 5000,
      maxLines: 100,
    });
    expect(fresh.warn).toBe(false);
    expect(fresh.refuse).toBe(false);
  });

  it("re-reading a region after mutating the file is not a loop", () => {
    const d = new DoomLoopDetector();
    for (let i = 0; i < PATH_WARN_THRESHOLD + 1; i++) d.check("read_file", { path: "f.ts", startLine: i, maxLines: 100 });
    d.noteMutation(); // file changed → read-window history cleared
    const after = d.check("read_file", {
      path: "f.ts",
      startLine: 0,
      maxLines: 100,
    });
    expect(after.warn).toBe(false);
    expect(after.refuse).toBe(false);
  });

  it("exposes the overlap threshold constant", () => {
    expect(DoomLoopDetector.PATH_OVERLAP_THRESHOLD).toBe(PATH_OVERLAP_THRESHOLD);
  });

  it("replays path-cached read_file across different windows", () => {
    const d = new DoomLoopDetector();
    // A realistic full-file body: the "(N lines, …)" header lets a later
    // windowed request be located and re-sliced from the cache.
    const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}\tline ${i + 1}`);
    const body = `(40 lines, 400 bytes)\n\n${lines.join("\n")}`;
    d.recordResult("read_file", { path: "big.ts" }, { content: body, artifactRef: "art_abc" });
    // A window fully inside the cached body is a genuine path hit, re-sliced.
    expect(
      d.cachedResultKind("read_file", {
        path: "big.ts",
        startLine: 10,
        maxLines: 20,
      }),
    ).toBe("path");
    const hit = d.cachedResult("read_file", {
      path: "big.ts",
      startLine: 10,
      maxLines: 20,
    });
    expect(hit?.artifactRef).toBe("art_abc");
    expect(hit?.content).toContain("showing lines 11-30");
    expect(hit?.content).toContain("11\tline 11");
    expect(hit?.content).not.toContain("1\tline 1\n");
  });

  it("clears path cache on mutation", () => {
    const d = new DoomLoopDetector();
    d.check("read_file", { path: "a.ts" });
    d.recordResult("read_file", { path: "a.ts" }, { content: "v1" });
    d.noteMutation();
    expect(d.cachedResult("read_file", { path: "a.ts", startLine: 0 })).toBeUndefined();
  });

  it("slices the cached full read to the requested window", () => {
    const d = new DoomLoopDetector();
    // A full read_file body as the tool emits it: header + numbered lines.
    const body = `(5 lines, 40 bytes)\n\n${["1\talpha", "2\tbeta", "3\tgamma", "4\tdelta", "5\tepsilon"].join("\n")}`;
    d.recordResult("read_file", { path: "big.ts" }, { content: body });

    // Windowed re-read (the post-fold recovery pattern) gets just its window.
    const hit = d.cachedResult("read_file", {
      path: "big.ts",
      startLine: 1,
      maxLines: 2,
    });
    expect(hit).toBeDefined();
    expect(hit!.content).toContain("showing lines 2-3");
    expect(hit!.content).toContain("2\tbeta");
    expect(hit!.content).toContain("3\tgamma");
    expect(hit!.content).not.toContain("4\tdelta");
    expect(hit!.content).not.toContain("1\talpha");

    // A request with no window args gets the full cached body verbatim.
    const full = d.cachedResult("read_file", { path: "big.ts" });
    expect(full!.content).toBe(body);
  });

  it("misses (re-reads) when the window starts outside what was cached", () => {
    const d = new DoomLoopDetector();
    const body = "(3 lines, 12 bytes)\n\n1\ta\n2\tb\n3\tc";
    d.recordResult("read_file", { path: "s.ts" }, { content: body });
    // Request for lines 11-15: the cached body only covers 1-3. Serving the
    // whole body here would hand back the wrong lines (the file head) labelled
    // as the requested window — the read-offset drift we must avoid. Instead
    // the cache misses so the caller re-runs the real read.
    expect(d.cachedResult("read_file", { path: "s.ts", startLine: 10, maxLines: 5 })).toBeUndefined();
    // And the prefix logic agrees it is not a path hit.
    expect(
      d.cachedResultKind("read_file", {
        path: "s.ts",
        startLine: 10,
        maxLines: 5,
      }),
    ).toBeNull();
  });

  it("misses when a window is requested but the cached body has no parseable header", () => {
    const d = new DoomLoopDetector();
    // A cached body without the "(N lines, …)" header cannot be located, so a
    // windowed request must re-read rather than guess at the full body.
    d.recordResult("read_file", { path: "h.ts" }, { content: "no-header-here\n\n1\ta" });
    expect(d.cachedResult("read_file", { path: "h.ts", startLine: 5, maxLines: 2 })).toBeUndefined();
    // A no-window request still replays the full cached body.
    expect(d.cachedResult("read_file", { path: "h.ts" })?.content).toContain("no-header-here");
  });

  it("never caches fold stubs (would make the blind spot permanent)", () => {
    const d = new DoomLoopDetector();
    const stub =
      "[folded tool_result of read_file (900 chars) — this call already ran and you already saw its output. Do NOT re-call read_file for the same target; work from the summary below or ask the user.]\nsome head";
    d.recordResult("read_file", { path: "f.ts" }, { content: stub });
    expect(d.cachedResult("read_file", { path: "f.ts" })).toBeUndefined();
    // …but a real (non-stub) result is cached and replayed normally.
    d.recordResult("read_file", { path: "f.ts" }, { content: "(1 lines, 6 bytes)\n\n1\tconst" });
    expect(d.cachedResult("read_file", { path: "f.ts" })?.content).toContain("const");
  });

  it("refuses re-asking a question the user already answered (info is in hand)", () => {
    const d = new DoomLoopDetector();
    const q1 = {
      questions: [{ id: "fire", question: "如果要辞退一个人，选择谁？" }],
    };
    // First ask is allowed.
    expect(d.check("ask_user_question", q1).refuse).toBe(false);
    // The user answers → mark it answered.
    d.markQuestionsAnswered(q1);
    // A reworded / re-id'd / data-appended repeat of the SAME question is now
    // refused — the information is already in hand, regardless of count.
    const reAsk = d.check("ask_user_question", {
      questions: [
        {
          id: "fire2",
          question: "如果要辞退一个人，你选择谁？\n\n当前数据：\n• 张三 1000\n• 李四 1091",
        },
      ],
    });
    expect(reAsk.refuse).toBe(true);
    expect(reAsk.message).toMatch(/already have the user's answer|do not ask it again/i);
  });

  it("allows asking a genuinely DIFFERENT question after one was answered", () => {
    const d = new DoomLoopDetector();
    const q1 = {
      questions: [{ id: "fire", question: "如果要辞退一个人，选择谁？" }],
    };
    d.check("ask_user_question", q1);
    d.markQuestionsAnswered(q1);
    // A different question is fine — this isn't a re-ask loop.
    const q2 = d.check("ask_user_question", {
      questions: [{ id: "raise", question: "给谁加薪？" }],
    });
    expect(q2.refuse).toBe(false);
  });
});

describe("DoomLoopDetector progress reset", () => {
  it("a successful edit resets the verification-command budget (edit→build is not a loop)", () => {
    const d = new DoomLoopDetector();
    const build = { command: "pnpm build" };
    for (let i = 0; i < 6; i++) {
      const r = d.check("bash", build);
      expect(r.warn).toBe(false);
      expect(r.refuse).toBe(false);
      const edit = { path: "src/a.ts", search: `a${i}`, replace: `b${i}` };
      d.check("edit_file", edit);
      d.noteProgress("edit_file", edit);
    }
  });

  it("keeps the editing call's own count so repeated no-op edits still warn", () => {
    const d = new DoomLoopDetector();
    const edit = { path: "a.ts", search: "x", replace: "x" };
    expect(d.check("edit_file", edit).warn).toBe(false); // 1
    d.noteProgress("edit_file", edit);
    expect(d.check("edit_file", edit).warn).toBe(false); // 2
    d.noteProgress("edit_file", edit);
    const third = d.check("edit_file", edit); // 3
    expect(third.warn).toBe(true);
    expect(third.refuse).toBe(false);
  });

  it("a shell mutation does not clear a repeated verify command's count", () => {
    const d = new DoomLoopDetector();
    const build = { command: "pnpm build" };
    for (let i = 0; i < 3; i++) {
      const r = d.check("bash", build);
      d.noteMutation();
      if (i < 2) expect(r.warn).toBe(false);
      else expect(r.warn).toBe(true);
    }
  });
});

describe("shared DedupCache across prompts", () => {
  it("a result recorded in one detector is replayed by the next when they share a cache", () => {
    const cache = new DedupCache();
    // Prompt 1: a fresh detector records a read into the shared cache.
    const d1 = new DoomLoopDetector(cache);
    d1.recordResult("read_file", { path: "src/big.ts" }, { content: "(1 lines, 5 bytes)\n\n1\thello", artifactRef: "art_x" });
    // Prompt 2 ("继续"): a brand-new detector — counters reset — but it shares
    // the cache, so the same read is served from cache instead of re-reading.
    const d2 = new DoomLoopDetector(cache);
    // Shared cache → the read is served from cache (the whole point of the
    // fix). Identical input matches exactly; a different window would be
    // path-keyed. Either way it's a hit.
    expect(d2.cachedResultKind("read_file", { path: "src/big.ts" })).not.toBeNull();
    expect(d2.cachedResult("read_file", { path: "src/big.ts" })?.content).toContain("hello");
  });

  it("without a shared cache, a new detector does NOT see the prior read", () => {
    const d1 = new DoomLoopDetector();
    d1.recordResult("read_file", { path: "a.ts" }, { content: "(1 lines)\n\n1\tx" });
    const d2 = new DoomLoopDetector(); // independent cache
    expect(d2.cachedResult("read_file", { path: "a.ts" })).toBeUndefined();
  });

  it("reset() clears counters but keeps the shared cache intact", () => {
    const cache = new DedupCache();
    const d = new DoomLoopDetector(cache);
    d.recordResult("read_file", { path: "k.ts" }, { content: "(1 lines)\n\n1\tv" });
    d.reset();
    // Cache survives reset (persistent across prompts); counters are cleared.
    expect(d.cachedResult("read_file", { path: "k.ts" })?.content).toContain("v");
  });

  it("evicts oldest exact entries when the entry cap is exceeded", () => {
    const cache = new DedupCache();
    for (let i = 0; i < 80; i++) {
      cache.recordResult("read_file", { path: `f${i}.ts` }, { content: `hit-${i}` });
    }
    // Cap is 64 across both maps — earliest reads should be gone.
    expect(cache.cachedResult("read_file", { path: "f0.ts" })).toBeUndefined();
    expect(cache.cachedResult("read_file", { path: "f79.ts" })?.content).toBe("hit-79");
  });
});
