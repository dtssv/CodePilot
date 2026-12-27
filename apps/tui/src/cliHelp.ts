/**
 * CLI help text — static data.
 */

export const HELP = `codepilot-tui — interactive terminal UI for CodePilot

Usage:
  codepilot-tui [options] [prompt...]

Options:
  --cwd <dir>                Project directory (default: $PWD)
  --model <name>             Override model (e.g. claude-sonnet-4-5)
  --provider <p>             One of anthropic|openai|copilot|gemini|azure|bedrock
  --yolo                     Start in yolo permission mode (auto-approve all)
  --mode <chat|plan|agent>   Start in a Collaboration mode
                               chat  — read-only Q&A (no edits, no shell)
                               plan  — read-only + plan; produces a plan
                               agent — full autonomy (default)
  --resume <id>              Resume an existing session
  --mock                     Use an in-memory mock session (no core needed; for UI dev)
  --screen-reader            Append-only linear transcript for screen readers

  Config composition:
  --profile <name>           Activate a named profile from the config's
                             "profiles" map. The profile is merged on top of
                             the base config (equivalent to setting
                             "activeProfile" or CODEPILOT_PROFILE).
  --config-patch '<json>'    Apply a JSON merge-patch on top of the final
                             resolved config. Objects merge recursively,
                             scalars/arrays replace, null deletes a key.
                             Example:
                               --config-patch '{"model":"gpt-4o","permissionMode":"yolo"}'

Subcommands:
  bundle export [path]       Export the resolved config + custom commands,
                             agents and skills to a single JSON bundle file
                             (default path: ./codepilot-bundle.json).
  bundle import <path>       Import a bundle: writes the config to
                             ~/.codepilot/config.json and the resources to
                             ~/.codepilot/{commands,agents,skills}/.

  Engine & serving (handled by the protocol CLI; see "codepilot <cmd> --help"):
  serve                      JSON-RPC over stdio.
  serve --web [--port N]     WebSocket + SPA on loopback (default port 18765).
  serve --daemon [--port N]  Shared local daemon; exits after 30s idle.
  web [--port N]             Open the web UI in a browser (same as serve --web).
  acp [--cwd D]              Agent Client Protocol over stdio, for editors.
  connect [HOST:PORT]        Attach the terminal to a running "serve" session.

  One-shot runs:
  run "<task>"               Run one task headlessly.
                               --model M --provider P --cwd D --yolo
                               --permission-mode ask|auto-edit|yolo|auto|dont-ask
                               --output-format text|json|stream-json
                               --allowed-tools a,b --max-turns N --json --quiet
  goal "<objective>"         Run a multi-round goal.
                               --max-rounds N --max-stalls N
  agent [DIR]                Open the task-oriented agent app window for DIR.

  Manage:
  config show|providers|add|remove|use|templates
                             Manage ~/.codepilot/config.json providers.
  export [session-id]        Export a transcript (default: newest session).
                               --format md|jsonl -o PATH
  update [--check]           Update in place from GitHub Releases.

  Headless / print mode (for scripts & CI):
  -p, --print                Run a single prompt to completion and exit.
                             Same path as run. Requires a prompt (positional
                             args or piped via stdin). Tool calls that need
                             approval are denied; they are never waited on.
  --output-format <fmt>      Print-mode output: text | json | stream-json
                                text        — final assistant text only (default)
                                json        — single result JSON object
                                stream-json — NDJSON, one event per line (realtime)
  --output-schema <json>     Structured-output JSON Schema, or a path to one
  --resume <id>              Continue an existing session
  --allowed-tools <t1,t2>    Restrict which tools the agent can use
                              (comma-separated, e.g. bash,read_file,write_file)
  --max-turns <N>            Maximum number of agent turns (default: 50)

  -h, --help                 Show this help
  -v, --version              Print the version and exit

If positional arguments are provided, they are joined and submitted as the
first prompt once the UI is ready (or as the sole prompt in --print mode).
`;
