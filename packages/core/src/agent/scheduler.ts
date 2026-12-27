/**
 * @deprecated Import from  `@codepilot/workspace/scheduledTasks.js` instead. Kept as a one-release
 * re-export so older callers keep resolving.
 */
export {
  listScheduledTasks,
  hasPendingScheduledTasks,
  addScheduledTask,
  updateScheduledTask,
  removeScheduledTask,
  calendarFieldsIn,
  parseCronField,
  parseCron,
  cronMatches,
  schedulerTick,
  startSchedulerWatcher,
} from "@codepilot/workspace/scheduledTasks.js";
export {
  runScheduledShellCommand,
  schedulerShellEnv,
} from "@codepilot/workspace/scheduledShell.js";
export type {
  ScheduledShellRunOptions,
  ScheduledShellRunResult,
} from "@codepilot/workspace/scheduledShell.js";
export type {
  ScheduledTask,
  ScheduledTaskKind,
  ScheduledDelivery,
  SchedulerTickContext,
  SchedulerWatcherHandle,
} from "@codepilot/workspace/scheduledTasks.js";
