// Mode appliers extracted from App.tsx: applying a provider / permission
// mode / preset / theme / vim mode / collaboration mode to the live session
// and mirroring the change into reducer state + the notice line. One
// concept: turning a user's mode choice into session + UI state. useCallback
// dependency arrays are verbatim from App.tsx.

import React from "react";
import type {
  AgentMode,
  PermissionMode,
  PermissionPresetName,
  SandboxStatus,
  SessionPublic,
} from "@codepilot/core";
import { setTheme } from "../theme.js";
import { saveThemePref, themeLabel } from "../themes.js";
import { loadEditorMode, saveEditorMode, type EditorMode } from "../editorMode.js";
import { sandboxStatusNotice } from "./sandboxStatus.js";
import type { TuiAction } from "../stateCore.js";

export interface ModeAppliersCtx {
  session: SessionPublic;
  dispatch: React.Dispatch<TuiAction>;
}

export function useModeAppliers(ctx: ModeAppliersCtx) {
  const { session, dispatch } = ctx;

  const applyProvider = React.useCallback(
    async (providerId: string) => {
      try {
        await session.models.setProvider(providerId);
        const pid = session.models.getProviderId() ?? providerId;
        dispatch({
          type: "set-model",
          model: session.models.getModel(),
          providerId: pid,
        });
        dispatch({
          type: "set-notice",
          text: `Provider → ${pid} · ${session.models.getModel()}`,
        });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Failed to set provider: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [session],
  );

  const applyPermissionMode = React.useCallback((mode: PermissionMode) => {
    dispatch({ type: "set-mode", mode });
    dispatch({ type: "set-notice", text: `Permission mode: ${mode}` });
  }, []);

  // Apply a named preset: hot-switch BOTH the permission mode and the sandbox
  // mode on the live session via Session.setPreset, then sync the UI's local
  // permission-mode state so the status bar and per-prompt posture match.
  const applyPreset = React.useCallback(
    async (name: PermissionPresetName) => {
      try {
        const out = await (session as unknown as { setPreset?: (n: PermissionPresetName) => { permissionMode: PermissionMode; sandbox: SandboxStatus } | Promise<{ permissionMode: PermissionMode; sandbox: SandboxStatus }> }).setPreset?.(name);
        if (out) {
          dispatch({ type: "set-mode", mode: out.permissionMode });
          dispatch({
            type: "set-notice",
            text: `Preset ${name}: ${out.permissionMode} · sandbox ${out.sandbox.mode}${sandboxStatusNotice(out.sandbox) ? `\n${sandboxStatusNotice(out.sandbox)}` : ""}`,
          });
          return;
        }
      } catch (err) {
        dispatch({ type: "set-notice", text: `Preset failed: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      dispatch({ type: "set-notice", text: `Preset ${name} is not available on this session` });
    },
    [session],
  );

  const applyTheme = React.useCallback((name: string) => {
    // Mutates the shared `color` palette in place; the set-notice dispatch
    // below forces a reducer state change so every component re-renders and
    // reads the new colours.
    const applied = setTheme(name);
    saveThemePref(applied);
    dispatch({ type: "set-notice", text: `Theme → ${themeLabel(applied)}` });
  }, []);

  const [editorMode, setEditorMode] = React.useState<EditorMode>(() => loadEditorMode());
  const applyVim = React.useCallback(
    (enabled?: boolean) => {
      const next: EditorMode = (enabled ?? editorMode !== "vim") ? "vim" : "default";
      setEditorMode(next);
      saveEditorMode(next);
      dispatch({
        type: "set-notice",
        text: next === "vim" ? "Vim bindings on — Esc for normal mode, i to insert" : "Vim bindings off",
      });
    },
    [editorMode],
  );

  const applyAgentMode = React.useCallback(
    async (mode: AgentMode) => {
      dispatch({ type: "set-agent-mode", mode });
      dispatch({
        type: "set-notice",
        text: `Collaboration mode → ${mode} (only ${
          mode === "chat"
            ? "safe read tools"
            : mode === "plan"
              ? "read tools + plan"
              : "all tools"
        } are exposed to the model)`,
      });
      try {
        await session.modes.setAgentMode(mode);
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Failed to switch collaboration mode: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [session],
  );
  return {
    editorMode,
    applyProvider,
    applyPermissionMode,
    applyPreset,
    applyTheme,
    applyVim,
    applyAgentMode,
  };
}
