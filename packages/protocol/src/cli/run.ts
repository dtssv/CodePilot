/**
 * Headless CLI commands — barrel. Implementation lives in
 * cliRun{Oneshot,Shared}.ts and cliRepl.ts; exact original export surface.
 */

export {
  cmdAgent,
  cmdGoal,
  cmdRun,
  headlessHelpText,
} from "./cliRunOneshot.js";
export {
  cmdRepl,
} from "./cliRepl.js";
