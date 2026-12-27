// TUI command handlers route model/provider capabilities and engine work
// through the shared config/engine RPC facades instead of importing engine
// internals.

import { afterEach, describe, expect, it } from "vitest";
import { setTuiConfigRpc, type TuiConfigRpc } from "../src/configRpc.js";
import { setTuiEngineRpc, type TuiEngineRpc } from "../src/engineRpc.js";
import { handleListModels, handleSetModel } from "../src/ui/app/handlersModelProvider.js";
import { handleGcArtifacts, handleScheduleList } from "../src/ui/app/handlersWork.js";

function collector() {
  const notices: string[] = [];
  const actions: Array<{ type: string; text?: string }> = [];
  return {
    notices,
    actions,
    dispatch: (a: { type: string; text?: string }) => {
      actions.push(a);
      if (a.type === "set-notice" && a.text) notices.push(a.text);
    },
  };
}

describe("TUI capability handlers use protocol facades", () => {
  afterEach(() => {
    setTuiConfigRpc(undefined);
    setTuiEngineRpc(undefined);
  });

  it("lists selectable models and resolves model targets through config RPC", async () => {
    const models = [
      { id: "p/alpha", providerId: "p", providerLabel: "P", model: "alpha", kind: "chat" as const },
      { id: "p/small", providerId: "p", providerLabel: "P", model: "small", kind: "small" as const },
    ];
    setTuiConfigRpc({
      selectableModels: async () => models,
      resolveModelTarget: async (model: string) => ({ model, providerId: "p" }),
    } as unknown as TuiConfigRpc);
    const rows: unknown[] = [];
    let shown = false;
    const listHost = {
      dispatch: () => {},
      setModelPickerRows: (r: unknown[]) => rows.push(r),
      setShowModelPicker: (v: boolean) => {
        shown = v;
      },
    } as never;
    await handleListModels({ kind: "list-models" }, listHost);
    expect(rows[0]).toEqual([models[0]]);
    expect(shown).toBe(true);

    const called: Array<[string, string | undefined]> = [];
    const { dispatch, notices } = collector();
    const setHost = {
      dispatch,
      session: {
        models: {
          getModel: () => "beta",
          getProviderId: () => "p",
          setModel: async (model: string, providerId?: string) => called.push([model, providerId]),
        },
      },
    } as never;
    await handleSetModel({ kind: "set-model", model: "beta" }, setHost);
    expect(called).toEqual([["beta", "p"]]);
    expect(notices[0]).toContain("p/beta");
  });

  it("lists scheduled tasks and reclaims artifacts through engine RPC", async () => {
    const gcCalls: Array<[string, boolean | undefined]> = [];
    setTuiEngineRpc({
      listScheduledTasks: async () => [
        {
          id: "task-1",
          title: "Ping",
          kind: "once",
          enabled: true,
          prompt: "ping",
        },
      ],
      gcProjectArtifacts: async (sessionId: string, dryRun?: boolean) => {
        gcCalls.push([sessionId, dryRun]);
        return { removed: 2, bytesReclaimed: 2048, scanned: 5, referenced: 3 };
      },
    } as unknown as TuiEngineRpc);

    const scheduled = collector();
    await handleScheduleList({ kind: "schedule-list" }, { dispatch: scheduled.dispatch } as never);
    expect(scheduled.notices[0]).toContain("task-1");
    expect(scheduled.notices[0]).toContain("Ping");

    const gc = collector();
    const host = { dispatch: gc.dispatch, session: { id: "sess-1" } } as never;
    await handleGcArtifacts({ kind: "gc-artifacts" }, host);
    expect(gcCalls).toEqual([["sess-1", undefined]]);
    expect(gc.notices[0]).toBe("Reclaimed 2 artifacts (2.0 KB); 3 still referenced.");
  });
});
