/**
 * Optional Docker-backed eval runner (not required for host evals).
 *
 * Host runner (`eval:host`) must succeed on a machine without Docker installed.
 * A future `eval:docker` entrypoint can wrap the same `EvalTask` plan inside an
 * isolated image; this module documents the contract only.
 */

export type EvalRunnerTarget = "host" | "docker";

export interface DockerRunnerConfig {
  image?: string;
  /** When true, fail fast if `docker` CLI is missing instead of falling back. */
  requireDocker?: boolean;
}

export interface DockerRunnerPlan {
  target: EvalRunnerTarget;
  config: DockerRunnerConfig;
}

export const DEFAULT_DOCKER_RUNNER_PLAN: DockerRunnerPlan = {
  target: "host",
  config: {
    image: "codepilot-eval:latest",
    requireDocker: false,
  },
};

/**
 * Returns whether Docker execution is selected. v1 host evals always use `host`.
 */
export function resolveRunnerTarget(plan: DockerRunnerPlan = DEFAULT_DOCKER_RUNNER_PLAN): EvalRunnerTarget {
  if (plan.target === "docker" && !plan.config.requireDocker) {
    return "host";
  }
  return plan.target;
}
