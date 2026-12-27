// Branch-matrix tests for job-completion notice wiring: status text mapping,
// tail attachment arms, media kind/dims formatting, suppression, recovery
// loops, and the completion-wake queue condition.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { wireJobCompletionNoticeRecovery } from "../src/sessionJobCompletions.js";

const bashListeners: Array<(meta: never) => void> = [];
const imageListeners: Array<(meta: never) => void> = [];
let recoverBash: unknown[] = [];
let recoverImage: unknown[] = [];
let suppressed = false;
let logTail: string | null = "tail-output";

vi.mock("@codepilot/tools/bashJobs.js", () => ({
  onJobCompletion: (_cwd: string, l: never) => {
    bashListeners.push(l);
    return () => {};
  },
  isJobCompletionSteerSuppressed: () => suppressed,
  recoverableJobCompletions: async () => recoverBash,
}));
vi.mock("@codepilot/tools/bashJobLogs.js", () => ({
  readJobLog: async () => {
    if (logTail === null) throw new Error("no log");
    return logTail;
  },
}));
vi.mock("@codepilot/tools/imageJobs.js", () => ({
  onImageJobCompletion: (_cwd: string, l: never) => {
    imageListeners.push(l);
    return () => {};
  },
  recoverableImageJobCompletions: async () => recoverImage,
}));

interface Notice {
  id: string;
  kind: string;
  text: string;
  mediaKind?: "image" | "video";
  mediaPaths?: string[];
  mediaWidth?: number;
  mediaHeight?: number;
}

function makeHost(persisted: unknown[] = []) {
  const notices: Notice[] = [];
  let wakes = 0;
  const host = {
    cwd: "/tmp",
    id: "sess1",
    jobListeners: [] as Array<() => void>,
    addJobListener(listener: () => void) {
      host.jobListeners.push(listener);
    },
    persisted: persisted as never[],
    emitSystemNotice(n: Notice) {
      notices.push(n);
    },
    turns: {
      queueSystemCompletionWake() {
        wakes += 1;
      },
    },
  };
  return { host, notices, wakes: () => wakes };
}

beforeEach(() => {
  bashListeners.length = 0;
  imageListeners.length = 0;
  recoverBash = [];
  recoverImage = [];
  suppressed = false;
  logTail = "tail-output";
});

describe("shell completion notice branch matrix", () => {
  const meta = (over: Record<string, unknown>) => ({
    id: "j1",
    command: "npm run build  &&  test",
    cwd: "/tmp",
    status: "exited",
    exitCode: 0,
    ownerSessionId: "sess1",
    ...over,
  });

  it("exited-zero attaches tail with paging hint and collapses whitespace", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({}));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices.length).toBe(1);
    expect(notices[0].text).toContain("exited with code 0");
    expect(notices[0].text).toContain("Last output:\ntail-output");
    expect(notices[0].text).toContain("next_offset: end");
    expect(notices[0].text).toContain("(npm run build && test)");
  });

  it("exited-nonzero without log tail points at bash_output", async () => {
    logTail = null;
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({ exitCode: 3 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices[0].text).toContain("exited with code 3");
    expect(notices[0].text).toContain('bash_output({ job_id: "j1" }) to read its output');
  });

  it("killed and failed statuses map to their own wording", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({ status: "killed", exitCode: undefined }));
    (bashListeners[0] as (m: unknown) => void)(meta({ status: "failed", id: "j2" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices[0].text).toContain("was killed");
    expect(notices[1].text).toContain("failed");
  });

  it("suppressed completions emit nothing", async () => {
    suppressed = true;
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({}));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices).toEqual([]);
  });

  it("recovery loop emits for recoverable shell jobs", async () => {
    recoverBash = [meta({ id: "rec1" })];
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    await new Promise((r) => setTimeout(r, 10));
    expect(notices.some((n) => n.id === "bashjob_rec1")).toBe(true);
  });

  it("ignores a shell completion owned by another session in the same cwd", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({ ownerSessionId: "sess-other" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices).toEqual([]);
  });

  it("delivers a shell completion owned by this session's subagent", async () => {
    const { host, notices } = makeHost([
      {
        type: "subagent",
        parentToolCallId: "t1",
        index: 0,
        objective: "scan",
        sessionId: "sub_abc",
      },
    ]);
    await wireJobCompletionNoticeRecovery(host);
    (bashListeners[0] as (m: unknown) => void)(meta({ ownerSessionId: "sub_abc" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(notices).toHaveLength(1);
    expect(notices[0].id).toBe("bashjob_j1");
  });
});

describe("media completion notice branch matrix", () => {
  const meta = (over: Record<string, unknown>) => ({
    id: "m1",
    cwd: "/tmp",
    kind: "image",
    promptExcerpt: "a cat",
    outputRel: "out/img.png",
    status: "done",
    ownerSessionId: "sess1",
    ...over,
  });

  it("image done with dimensions formats preview hint", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ width: 512, height: 256, resultPath: "/abs/img.png" }));
    expect(notices[0].text).toContain("Image job m1 finished");
    expect(notices[0].text).toContain("(512x256)");
    expect(notices[0].text).toContain("read_image");
  });

  it("video done formats playback hint; failure includes error and no-retry instruction", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ kind: "video", id: "v1" }));
    (imageListeners[0] as (m: unknown) => void)(meta({ status: "failed", id: "f1", error: "boom" }));
    expect(notices[0].text).toContain("Video job v1 finished");
    expect(notices[0].text).toContain("play it in the workspace");
    expect(notices[1].text).toContain("failed: boom");
    expect(notices[1].text).toContain("do not retry on your own");
  });

  it("failure without error falls back to unknown error", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ status: "failed", id: "f2" }));
    expect(notices[0].text).toContain("unknown error");
  });

  it("done carries structured media fields for client previews", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(
      meta({
        width: 512,
        height: 256,
        resultPaths: ["generated-images/a-1.png", "generated-images/a-2.png"],
      }),
    );
    expect(notices[0].mediaKind).toBe("image");
    expect(notices[0].mediaPaths).toEqual(["generated-images/a-1.png", "generated-images/a-2.png"]);
    expect(notices[0].mediaWidth).toBe(512);
    expect(notices[0].mediaHeight).toBe(256);
    // The text enumerates every candidate so text-only clients lose nothing.
    expect(notices[0].text).toContain("`generated-images/a-1.png`");
    expect(notices[0].text).toContain("`generated-images/a-2.png`");
  });

  it("legacy single resultPath normalizes into the mediaPaths array", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ resultPath: "generated-images/solo.png" }));
    expect(notices[0].mediaPaths).toEqual(["generated-images/solo.png"]);
    expect(notices[0].text).toContain("saved to `generated-images/solo.png`");
  });

  it("failure carries no media fields and video reports its own kind", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ status: "failed", id: "f3" }));
    (imageListeners[0] as (m: unknown) => void)(
      meta({
        kind: "video",
        id: "v2",
        resultPaths: ["generated-videos/v.mp4"],
      }),
    );
    expect(notices[0].mediaKind).toBeUndefined();
    expect(notices[0].mediaPaths).toBeUndefined();
    expect(notices[1].mediaKind).toBe("video");
    expect(notices[1].mediaPaths).toEqual(["generated-videos/v.mp4"]);
  });

  it("ignores a media completion owned by another session in the same cwd", async () => {
    const { host, notices } = makeHost();
    await wireJobCompletionNoticeRecovery(host);
    (imageListeners[0] as (m: unknown) => void)(meta({ ownerSessionId: "sess-other" }));
    expect(notices).toEqual([]);
  });
});

describe("completion-wake queue condition", () => {
  it("pending completion notice in persisted history queues a wake", async () => {
    const persisted = [
      {
        type: "system_notice",
        id: "n1",
        kind: "background_job_completion",
        text: "x",
      },
    ];
    const { host, wakes } = makeHost(persisted);
    await wireJobCompletionNoticeRecovery(host);
    expect(wakes()).toBe(1);
  });

  it("clean history queues nothing", async () => {
    const { host, wakes } = makeHost([]);
    await wireJobCompletionNoticeRecovery(host);
    expect(wakes()).toBe(0);
  });
});
