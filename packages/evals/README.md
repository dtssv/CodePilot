# @codepilot/evals

Agent tasks with checkable outcomes, run through a real CodePilot session.

## Tasks

`src/tasks/` holds the tasks and `src/plan.ts` defines their shape. Each one has a workspace, one or
more user turns, checks, and a reference solution: the model responses that solve it.

The checks read the final answer, the tools called, the files left behind and, for code, hidden tests
that are added after the run and executed inside the OS sandbox. They never read the prompt.

`test/eval-host.test.ts` runs every task three times without a model:

- the reference solution must pass, so the task is solvable and the tools it needs work;
- an agent that only says "Done." must fail;
- an agent that repeats the request must fail.

A new task needs nothing else to be covered by these three.

## Run without a model

```bash
corepack pnpm --filter @codepilot/evals eval:host
```

The browser task is skipped where no Chromium-based browser is installed. `web-fetch-local` runs
offline against a loopback fixture; the public-page `web-fetch-shasum` reference runs only with
`EVAL_ONLINE=1`, because it reads a public page.

## Offline evaluation report (no model network)

Deterministic offline evals cover skill path-trigger accuracy, memory recall
precision/recall/false recall, the stall-detector ablation matrix, compaction
threshold ablations, and model-family prompt / cache-breakpoint structure.
They use scripted or local deterministic providers and make no network calls;
real-model pass@k, per-family quality, and cache_read/cache_write metrics stay
pending user quota authorization.

```bash
corepack pnpm --filter @codepilot/evals eval:offline:test
corepack pnpm --filter @codepilot/evals eval:offline
```

`eval:offline` writes `docs/PEER-ALIGNMENT-EVAL-REPORT.{json,md}` (docs are
gitignored) with the exact offline results and pending-online commands.

## Run with a model

This spends tokens. It needs `CODEPILOT_EVAL_MATRIX=1` and `LLM_API_KEY`, and usually `LLM_PROVIDER`,
`LLM_MODEL` and `LLM_BASE_URL`:

```bash
CODEPILOT_EVAL_MATRIX=1 LLM_MODELS=model-a,model-b EVAL_REPETITIONS=5 \
  corepack pnpm --filter @codepilot/evals eval:matrix
```

| Variable | Meaning |
|---|---|
| `LLM_MODELS` | Comma list; every variant runs once per model. Overrides `LLM_MODEL` |
| `EVAL_REPETITIONS` | Runs per task and variant, default 5 |
| `EVAL_VARIANTS` | Comma list from `heuristicAblationVariants`, default `baseline` |
| `EVAL_TASKS` | Comma list of task ids, default all that can run here |
| `EVAL_PRICE_IN`, `EVAL_PRICE_OUT` | USD per million tokens, used when the provider reports no cost |
| `EVAL_CASSETTE_DIR` | Record HTTP on the first run and replay it afterwards |
| `EVAL_RECORD_MODE` | `auto`, `record`, `replay` or `passthrough` |

The report is written to `.eval/matrix-<timestamp>/report.{json,md}`:

- pass@k is the unbiased estimate `1 − C(n−c,k)/C(n,k)`.
- Steps, prompt tokens and duration are given as mean, standard deviation, minimum and maximum. One
  repetition cannot show any variation.
- Prompt tokens include cached ones. The cache hit rate is the cached share of them.
- A run whose last request failed at the provider is `errored`, not failed, and marks its cell
  `blocked`: its numbers are not comparable.
- An unknown cost is reported as unavailable, never as 0.

Cassettes store authorization headers and `key`/`token` query parameters as `[REDACTED]`.

## Layout

| Path | Role |
|---|---|
| `src/harness.ts` | Runs one task: workspace, local page, runner, verdict, report |
| `src/verify.ts` | The checks |
| `src/availability.ts` | Whether this machine can run a task |
| `src/runners/reference.ts` | Fixed model responses through a real session |
| `src/runners/sessionHost.ts` | A real model through a real session, and usage accounting |
| `src/runners/logReplay.ts` | Model responses taken from a session log |
| `src/matrix.ts` | Task × variant × repetition, statistics and report |
| `src/recorder.ts` | HTTP record and replay, with injected stream faults |
