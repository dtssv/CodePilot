# @codepilot/evals

Host-side eval harness for CodePilot agent scenarios. v1 replays deterministic scripted tool transcripts so assertions run without LLM credentials; the same plan and harness are intended to drive an in-process `Session` later.

## Run

From the repo root:

```bash
corepack pnpm --filter @codepilot/evals eval:host
```

Or from this package:

```bash
corepack pnpm eval:host
```

Reports are written under `packages/evals/.eval/<task-id>/` (`transcript.json`, `usage.json`, `meta.json`).

## Layout

| Path | Role |
|------|------|
| `src/plan.ts` | Ten eval tasks (edit, search, bash, permission-deny, compaction) |
| `src/harness.ts` | Fixture workspace + assertions + report hook |
| `src/runners/scripted.ts` | Deterministic host runner for v1 |
| `src/runners/sessionHost.ts` | Real `Session` runs (`createLiveSessionHostRunner`) + `usageFromEvents` (tokens / requests / cost) |
| `src/matrix.ts` | task × variant × repetition matrix, pass@k, cost, flaky/blocked flags, heuristic-ablation variants |
| `src/recorder.ts` | HTTP record/replay cassettes with replay-time faults (`eof` / `reset` / `status`) |

Docker-based isolation is documented in `src/docker.ts` but is not required for `eval:host`.

## Real-model matrix (M2)

Needs `LLM_API_KEY` (and usually `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`) plus `CODEPILOT_EVAL_MATRIX=1`:

```bash
CODEPILOT_EVAL_MATRIX=1 EVAL_REPETITIONS=5 EVAL_VARIANTS=baseline,no-degeneration \
  EVAL_CASSETTE_DIR=.eval/cassettes corepack pnpm --filter @codepilot/evals eval:matrix
```

- Every arm is `(task, variant, repetition)`; variant order alternates per repetition.
- pass@k is the unbiased estimator `1 − C(n−c,k)/C(n,k)` over scored runs; errored arms are counted
  separately and mark the cell `blocked` (numbers not comparable). One repetition cannot show flakiness.
- Cost comes from provider-reported `costUSD`, else from `EVAL_PRICE_IN` / `EVAL_PRICE_OUT` (USD per
  million tokens); otherwise it is reported as unavailable, never as 0.
- With `EVAL_CASSETTE_DIR`, each arm records to `<dir>/<variant>/<task>/rep-<n>.json` on the first run and
  replays it afterwards (`EVAL_RECORD_MODE=record|replay|passthrough|auto`). Replay can inject a
  truncated (`eof`) or reset (`reset`) stream at a byte offset to exercise P0-1 recovery offline.
  Authorization / API-key headers and `key`/`token` query params are stored as `[REDACTED]`.

Reports land in `.eval/matrix-<timestamp>/report.{json,md}`.
