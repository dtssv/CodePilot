/**
 * Engine-operations cluster: remote pairing (QR mint/revoke), scheduled tasks
 * (idle/once/daily/weekly/interval/cron creation and editing), and engine
 * self-update. The composition shell stays in useSettingsExtras.
 */
import { useEffect, useState } from "react";
import { t } from "../../i18n.js";
import { describeError } from "../../protocol/client.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import { resolveServeUrl } from "./helpers.js";
import type { ScheduleModelOpt, Task } from "./types.js";

type TaskKind = "idle" | "once" | "daily" | "weekly" | "interval" | "cron";

/** Default title for an idle-task draft: user data, so it is minted through
 * the locale channel rather than pinned to either natural language. */
function defaultIdleTitle(): string {
  return t("Idle task");
}

export type UseEngineOpsParams = {
  cp: Codepilot;
  section: string;
  setBusy: (busy: boolean) => void;
  setError: (err: string | undefined) => void;
  setNotice: (notice: string | undefined) => void;
};

type ScheduleTaskInput = Parameters<Codepilot["client"]["addScheduledTask"]>[0];
type ScheduleFields = Pick<ScheduleTaskInput, "idleAfterMs" | "runAt" | "at" | "daysOfWeek" | "everyMinutes" | "cron" | "timezone">;

function parseIdleModel(idleModelKey: string): {
  model?: string;
  providerId?: string;
} {
  if (!idleModelKey.trim()) return {};
  if (!idleModelKey.includes("::")) return { model: idleModelKey.trim() };
  const [providerId, ...rest] = idleModelKey.split("::");
  const model = rest.join("::").trim();
  if (!model) return {};
  return providerId ? { model, providerId } : { model };
}

function buildScheduleFields(input: {
  taskKind: TaskKind;
  taskOnceAt: string;
  taskAt: string;
  taskEvery: number;
  taskCron: string;
  taskTimezone: string;
  taskWeekdays: number[];
}): ScheduleFields {
  const { taskKind, taskOnceAt, taskAt, taskEvery, taskCron, taskTimezone, taskWeekdays } = input;
  return {
    ...(taskKind === "idle" ? { idleAfterMs: 10 * 60 * 1000 } : {}),
    ...(taskKind === "once" ? { runAt: taskOnceAt ? new Date(taskOnceAt).getTime() : Date.now() } : {}),
    ...(taskKind === "daily" ? { at: taskAt } : {}),
    ...(taskKind === "weekly" ? { at: taskAt, daysOfWeek: taskWeekdays } : {}),
    ...(taskKind === "interval" ? { everyMinutes: Math.max(1, taskEvery) } : {}),
    ...(taskKind === "cron" ? { cron: taskCron.trim() } : {}),
    ...((taskKind === "daily" || taskKind === "weekly" || taskKind === "cron") && taskTimezone.trim() ? { timezone: taskTimezone.trim() } : {}),
  };
}

type EngineUpdateParams = Pick<UseEngineOpsParams, "cp" | "setError" | "setNotice">;

function useEngineUpdate({ cp, setError, setNotice }: EngineUpdateParams) {
  const { client } = cp;
  const [updateInfo, setUpdateInfo] = useState<{
    current: string;
    latest: string | null;
    available: boolean;
    canAutoApply: boolean;
  } | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);

  const checkUpdate = async (): Promise<void> => {
    setUpdateBusy(true);
    setError(undefined);
    try {
      const { engine } = await client.checkEngineUpdate();
      setUpdateInfo({
        current: engine.current,
        latest: engine.latest,
        available: engine.available,
        canAutoApply: engine.canAutoApply,
      });
      if (!engine.available) setNotice(`${t("You’re up to date")} (${engine.current})`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setUpdateBusy(false);
    }
  };

  const applyUpdate = async (): Promise<void> => {
    setUpdateBusy(true);
    setError(undefined);
    try {
      const r = await client.applyEngineUpdate();
      setNotice(r.applied ? `${t("Updated to")} ${r.version}. ${t("Restart to use the new engine.")}` : r.message || t("Update could not be applied"));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setUpdateBusy(false);
    }
  };

  return { updateInfo, updateBusy, applyUpdate, checkUpdate };
}

type RemotePairingParams = Pick<UseEngineOpsParams, "cp" | "section" | "setBusy" | "setError" | "setNotice">;

function useRemotePairing({ cp, section, setBusy, setError, setNotice }: RemotePairingParams) {
  const { client, state } = cp;
  const [qr, setQr] = useState<{
    url: string;
    code: string;
    expiresAt: number;
    qrDataUrl: string;
  } | null>(null);
  // Workspaces to authorize for the next QR (the phone lists exactly these).
  // Defaults to the active workspace; the user can tick more before minting.
  const [pairCwds, setPairCwds] = useState<string[]>([]);

  // Entering the Remote tab: default the authorize list to the active cwd.
  useEffect(() => {
    if (section !== "remote") return;
    setPairCwds(state.cwd ? [state.cwd] : []);
  }, [section, state.cwd]);

  const togglePairCwd = (cwd: string): void => {
    setPairCwds((prev) => (prev.includes(cwd) ? prev.filter((c) => c !== cwd) : [...prev, cwd]));
  };

  const mintQr = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const serveUrl = resolveServeUrl();
      // Active workspace is always authorized; the ticked extras ride along.
      const active = state.cwd || undefined;
      const extras = pairCwds.filter((c) => c && c !== state.cwd);
      const r = await client.mintRemotePairing({
        serveUrl,
        cwd: active,
        cwds: extras.length ? [...(active ? [active] : []), ...extras] : undefined,
        sessionId: state.sessionId || undefined,
      });
      setQr({
        url: r.qrPayload,
        code: r.code,
        expiresAt: r.expiresAt,
        qrDataUrl: r.qrDataUrl,
      });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const revokeAllRemote = async (): Promise<void> => {
    if (!window.confirm(t("Revoke all remote access? Paired devices will need to scan a new code."))) return;
    setBusy(true);
    try {
      await client.revokeAllRemote();
      setNotice(t("All remote grants revoked."));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return { pairCwds, togglePairCwd, mintQr, qr, revokeAllRemote };
}

function useTaskDraft() {
  const [idlePrompt, setIdlePrompt] = useState("");
  const [idleTitle, setIdleTitle] = useState(defaultIdleTitle());
  const [taskKind, setTaskKind] = useState<TaskKind>("idle");
  const [taskAt, setTaskAt] = useState("09:00");
  const [taskOnceAt, setTaskOnceAt] = useState(""); // datetime-local value for one-time tasks
  const [taskEvery, setTaskEvery] = useState(60);
  const [taskCron, setTaskCron] = useState("0 9 * * *");
  const [taskTimezone, setTaskTimezone] = useState("");
  const [taskWeekdays, setTaskWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [idleModelKey, setIdleModelKey] = useState(""); // "" = default; else providerId::model
  const [idleAgentMode, setIdleAgentMode] = useState<"chat" | "plan" | "agent">("agent");
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);

  const cancelEditIdle = (): void => {
    setEditingTaskId(null);
    setIdleTitle(defaultIdleTitle());
    setIdlePrompt("");
    setIdleModelKey("");
    setIdleAgentMode("agent");
    setTaskKind("idle");
    setTaskOnceAt("");
  };

  const beginEditIdle = (task: Task): void => {
    setEditingTaskId(task.id);
    setIdleTitle(task.title);
    setIdlePrompt(task.prompt ?? "");
    setIdleAgentMode(task.agentMode ?? "agent");
    if (task.kind === "idle" || task.kind === "once" || task.kind === "daily" || task.kind === "weekly" || task.kind === "interval" || task.kind === "cron") {
      setTaskKind(task.kind);
    }
    if (task.at) setTaskAt(task.at);
    if (task.cron) setTaskCron(task.cron);
    if (task.timezone) setTaskTimezone(task.timezone);
    if (Array.isArray(task.daysOfWeek)) setTaskWeekdays(task.daysOfWeek);
    if (task.runAt) {
      // Convert epoch ms → local datetime-local string (YYYY-MM-DDTHH:mm).
      const d = new Date(task.runAt);
      const pad = (n: number) => String(n).padStart(2, "0");
      setTaskOnceAt(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
    }
    if (task.everyMinutes) setTaskEvery(task.everyMinutes);
    setIdleModelKey(task.model && task.providerId ? `${task.providerId}::${task.model}` : task.model ? task.model : "");
  };

  return {
    idleTitle,
    setIdleTitle,
    idlePrompt,
    setIdlePrompt,
    taskKind,
    setTaskKind,
    taskOnceAt,
    setTaskOnceAt,
    taskAt,
    setTaskAt,
    taskEvery,
    setTaskEvery,
    taskCron,
    setTaskCron,
    taskWeekdays,
    setTaskWeekdays,
    taskTimezone,
    setTaskTimezone,
    idleModelKey,
    setIdleModelKey,
    idleAgentMode,
    setIdleAgentMode,
    editingTaskId,
    setEditingTaskId,
    cancelEditIdle,
    beginEditIdle,
  };
}

type ScheduledTasksParams = Pick<UseEngineOpsParams, "cp" | "setBusy" | "setError" | "setNotice"> & {
  draft: ReturnType<typeof useTaskDraft>;
};

function useScheduledTasks({ cp, draft, setBusy, setError, setNotice }: ScheduledTasksParams) {
  const { client, state } = cp;
  const [tasks, setTasks] = useState<Task[]>([]);
  const [scheduleModels, setScheduleModels] = useState<ScheduleModelOpt[]>([]);
  const {
    idlePrompt,
    idleTitle,
    taskKind,
    taskAt,
    taskOnceAt,
    taskEvery,
    taskCron,
    taskTimezone,
    taskWeekdays,
    idleModelKey,
    idleAgentMode,
    editingTaskId,
    setIdlePrompt,
    setEditingTaskId,
    cancelEditIdle,
  } = draft;

  /** Schedule-section reload: task list plus the selectable chat models. */
  const reloadSchedule = async (): Promise<void> => {
    if (state.connection !== "connected") return;
    const [s, cfg] = await Promise.all([client.listScheduledTasks(), client.getConfig().catch(() => null)]);
    setTasks(s.tasks as Task[]);
    if (cfg) {
      setScheduleModels(
        cfg.selectableModels
          .filter((m) => m.kind === "chat")
          .map((m) => ({
            id: m.id,
            providerId: m.providerId,
            providerLabel: m.providerLabel,
            model: m.model,
          })),
      );
    }
  };

  const addIdle = async (): Promise<boolean> => {
    if (!idlePrompt.trim()) return false;
    setBusy(true);
    try {
      const { model, providerId } = parseIdleModel(idleModelKey);
      await client.addScheduledTask({
        title: idleTitle.trim() || t("Scheduled task"),
        prompt: idlePrompt.trim(),
        cwd: state.cwd || undefined,
        kind: taskKind,
        ...buildScheduleFields({
          taskKind,
          taskOnceAt,
          taskAt,
          taskEvery,
          taskCron,
          taskTimezone,
          taskWeekdays,
        }),
        model,
        providerId,
        agentMode: idleAgentMode,
      });
      setIdlePrompt("");
      setEditingTaskId(null);
      await reloadSchedule();
      setNotice(taskKind === "idle" ? t("Idle task queued — runs when the engine is free.") : t("Scheduled task saved."));
      return true;
    } catch (err) {
      setError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEditIdle = async (): Promise<boolean> => {
    if (!editingTaskId || !idlePrompt.trim()) return false;
    setBusy(true);
    try {
      const { model, providerId } = parseIdleModel(idleModelKey);
      await client.updateScheduledTask(editingTaskId, {
        title: idleTitle.trim() || defaultIdleTitle(),
        prompt: idlePrompt.trim(),
        ...buildScheduleFields({
          taskKind,
          taskOnceAt,
          taskAt,
          taskEvery,
          taskCron,
          taskTimezone,
          taskWeekdays,
        }),
        model,
        providerId,
        agentMode: idleAgentMode,
      });
      cancelEditIdle();
      await reloadSchedule();
      setNotice(t("Idle task updated."));
      return true;
    } catch (err) {
      setError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const removeTask = async (id: string): Promise<void> => {
    if (!window.confirm(t("Remove this scheduled task?"))) return;
    setBusy(true);
    try {
      await client.removeScheduledTask(id);
      if (editingTaskId === id) cancelEditIdle();
      await reloadSchedule();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const togglePaused = async (task: Task): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await client.updateScheduledTask(task.id, { paused: !task.paused });
      await reloadSchedule();
      setNotice(task.paused ? t("Task resumed.") : t("Task paused."));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    tasks,
    scheduleModels,
    reloadSchedule,
    addIdle,
    saveEditIdle,
    removeTask,
    togglePaused,
  };
}

export function useEngineOps({ cp, section, setBusy, setError, setNotice }: UseEngineOpsParams) {
  const update = useEngineUpdate({ cp, setError, setNotice });
  const pairing = useRemotePairing({
    cp,
    section,
    setBusy,
    setError,
    setNotice,
  });
  const draft = useTaskDraft();
  const schedule = useScheduledTasks({
    cp,
    draft,
    setBusy,
    setError,
    setNotice,
  });

  return {
    updateInfo: update.updateInfo,
    updateBusy: update.updateBusy,
    applyUpdate: update.applyUpdate,
    checkUpdate: update.checkUpdate,
    pairCwds: pairing.pairCwds,
    togglePairCwd: pairing.togglePairCwd,
    mintQr: pairing.mintQr,
    qr: pairing.qr,
    revokeAllRemote: pairing.revokeAllRemote,
    idleTitle: draft.idleTitle,
    setIdleTitle: draft.setIdleTitle,
    idlePrompt: draft.idlePrompt,
    setIdlePrompt: draft.setIdlePrompt,
    taskKind: draft.taskKind,
    setTaskKind: draft.setTaskKind,
    taskOnceAt: draft.taskOnceAt,
    setTaskOnceAt: draft.setTaskOnceAt,
    taskAt: draft.taskAt,
    setTaskAt: draft.setTaskAt,
    taskEvery: draft.taskEvery,
    setTaskEvery: draft.setTaskEvery,
    taskCron: draft.taskCron,
    setTaskCron: draft.setTaskCron,
    taskWeekdays: draft.taskWeekdays,
    setTaskWeekdays: draft.setTaskWeekdays,
    taskTimezone: draft.taskTimezone,
    setTaskTimezone: draft.setTaskTimezone,
    idleModelKey: draft.idleModelKey,
    setIdleModelKey: draft.setIdleModelKey,
    idleAgentMode: draft.idleAgentMode,
    setIdleAgentMode: draft.setIdleAgentMode,
    scheduleModels: schedule.scheduleModels,
    editingTaskId: draft.editingTaskId,
    saveEditIdle: schedule.saveEditIdle,
    cancelEditIdle: draft.cancelEditIdle,
    addIdle: schedule.addIdle,
    tasks: schedule.tasks,
    beginEditIdle: draft.beginEditIdle,
    removeTask: schedule.removeTask,
    togglePaused: schedule.togglePaused,
    reloadSchedule: schedule.reloadSchedule,
  };
}
