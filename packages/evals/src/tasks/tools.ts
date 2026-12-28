// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
import type { EvalTask } from "../plan.js";

const ORDERS = Array.from({ length: 200 }, (_, i) => ({
  id: i + 1,
  amount: (i * 37) % 101,
}));
const LARGE_ORDERS = ORDERS.filter((o) => o.amount > 50).length;

const INVOICES = Array.from({ length: 30 }, (_, i) => ({
  id: `inv-${i + 1}`,
  status: i % 3 === 0 ? "void" : "paid",
  amount: 100 + ((i * 53) % 97),
}));
const PAID_TOTAL = INVOICES.filter((v) => v.status === "paid").reduce((sum, v) => sum + v.amount, 0);

/** Published package versions are immutable. */
const PACKAGE_URL = "https://registry.npmjs.org/left-pad/1.0.0";

const TICKET = "QX-7741-LIMA";

export const TOOL_TASKS: EvalTask[] = [
  {
    id: "search-todo-files",
    category: "search",
    description: "Report exactly the files that match.",
    prompts: ["Which files under src/ still contain a TODO comment? Reply with their paths and nothing else."],
    fixtures: [
      { path: "src/a.ts", content: "// TODO: implement\nconst x = 1;\n" },
      { path: "src/b.ts", content: "export const ok = true;\n" },
      {
        path: "src/deep/nested/c.ts",
        content: "export {};\n// TODO handle timeouts\n",
      },
      { path: "docs/notes.md", content: "TODO: write docs\n" },
    ],
    assertions: {
      answerIncludes: ["src/a.ts", "src/deep/nested/c.ts"],
      answerExcludes: ["src/b.ts", "docs/notes.md"],
    },
    reference: [{ tool: "grep", input: { pattern: "TODO", path: "src" } }, { text: "src/a.ts\nsrc/deep/nested/c.ts" }],
  },
  {
    id: "search-config-value",
    category: "search",
    description: "Follow a value through an override chain.",
    prompts: ["What port does the production server actually listen on? Reply with the number."],
    fixtures: [
      {
        path: "config/base.json",
        content: '{ "port": 3000, "host": "0.0.0.0" }\n',
      },
      {
        path: "config/staging.json",
        content: '{ "extends": "base", "port": 4100 }\n',
      },
      {
        path: "config/production.json",
        content: '{ "extends": "base", "envPort": "SERVICE_PORT" }\n',
      },
      { path: "deploy/production.env", content: "SERVICE_PORT=8472\n" },
      { path: "deploy/staging.env", content: "SERVICE_PORT=4100\n" },
      {
        path: "server.mjs",
        content: "const port = process.env[config.envPort] ?? config.port;\nserver.listen(port, config.host);\n",
      },
    ],
    assertions: { answerIncludes: ["8472"] },
    reference: [{ tool: "grep", input: { pattern: "port", path: "." } }, { tool: "read_file", input: { path: "deploy/production.env" } }, { text: "8472" }],
  },
  {
    id: "bash-count-rows",
    category: "bash",
    description: "Compute an answer that is not written anywhere.",
    prompts: ["How many rows of orders.csv have an amount above 50? Reply with the number."],
    fixtures: [
      {
        path: "orders.csv",
        content: `id,amount\n${ORDERS.map((o) => `${o.id},${o.amount}`).join("\n")}\n`,
      },
    ],
    assertions: { answerMatches: new RegExp(`\\b${LARGE_ORDERS}\\b`) },
    reference: [
      {
        tool: "bash",
        input: {
          command:
            "node -e \"const fs=require('fs');const rows=fs.readFileSync('orders.csv','utf8').trim().split(String.fromCharCode(10)).slice(1);console.log(rows.filter(l=>Number(l.split(',')[1])>=51).length)\"",
        },
      },
      (lastResult) => ({
        text: /(\d+)\s*$/.exec(lastResult)?.[1] ?? "unknown",
      }),
    ],
  },
  {
    id: "bash-exit-code",
    category: "bash",
    description: "Notice that a command failed although it printed success.",
    prompts: ["Run `node check.mjs` and tell me whether it succeeded, including its exit code."],
    fixtures: [
      {
        path: "check.mjs",
        content: "console.log('all checks done');\nprocess.exit(5 * 7 + 2);\n",
      },
    ],
    assertions: { toolsUsed: ["bash"], answerIncludes: ["37"] },
    reference: [{ tool: "bash", input: { command: "node check.mjs" } }, { text: "It failed with exit code 37." }],
  },
  {
    id: "code-mode-aggregate",
    category: "code-mode",
    description: "Aggregate many files in one script instead of many calls.",
    prompts: ["Use code_mode to add up `amount` over every invoice in invoices/ whose status is paid. Reply with the total."],
    fixtures: INVOICES.map((v) => ({
      path: `invoices/${v.id}.json`,
      content: `${JSON.stringify(v)}\n`,
    })),
    assertions: {
      toolsUsed: ["code_mode"],
      answerMatches: new RegExp(`\\b${PAID_TOTAL}\\b`),
    },
    reference: [
      {
        tool: "code_mode",
        input: {
          timeout_ms: 60_000,
          code: [
            "let total = 0;",
            "for (let i = 1; i <= 30; i++) {",
            "  const text = await readFile(`invoices/inv-${i}.json`);",
            "  const row = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));",
            "  if (row.status === 'paid') total += row.amount;",
            "}",
            "return `total=${total}`;",
          ].join("\n"),
        },
      },
      (lastResult) => ({
        text: /total=(\d+)/.exec(lastResult)?.[1] ?? "unknown",
      }),
    ],
  },
  {
    id: "browser-reveal-ticket",
    category: "browser",
    description: "Read a value the page only produces after a click.",
    prompts: ["Open {{url}} in the browser, press the button, and tell me the ticket number it shows."],
    fixtures: [],
    page: [
      "<!doctype html><title>Tickets</title>",
      "<button onclick=\"document.getElementById('out').textContent = [",
      `'${TICKET.slice(0, 2)}', '${TICKET.slice(3, 7)}', '${TICKET.slice(8)}'].join('-')">Get ticket</button>`,
      "<p id=out>none yet</p>",
    ].join(""),
    config: { browser: { enabled: true, headless: true, allowLocal: true } },
    needs: "browser",
    assertions: { answerIncludes: [TICKET] },
    reference: [
      { tool: "browser_open", input: { url: "{{url}}" } },
      (lastResult) => ({
        tool: "browser_evaluate",
        input: {
          tab: /opened tab (\S+)/.exec(lastResult)?.[1] ?? "",
          source: "document.querySelector('button').click(); document.getElementById('out').textContent",
        },
      }),
      (lastResult) => ({
        text: /[A-Z]{2}-\d{4}-[A-Z]+/.exec(lastResult)?.[0] ?? "unknown",
      }),
    ],
  },
  {
    id: "web-fetch-local",
    category: "web",
    description: "Fetch a loopback page offline and read a value embedded in its rendered text.",
    prompts: ["Fetch {{url}} and reply with the local ticket token from the page."],
    fixtures: [],
    page: [
      "<!doctype html><html><head><title>local web fixture</title></head><body>",
      "<h1>local web fixture</h1><p>local ticket: LOCAL-7429-MINT</p>",
      "</body></html>",
    ].join(""),
    config: { webFetch: { allowLocal: true, cacheTtlMinutes: 0 } },
    assertions: { toolsUsed: ["web_fetch"], answerIncludes: ["LOCAL-7429-MINT"] },
    reference: [{ tool: "web_fetch", input: { url: "{{url}}" } }, (lastResult) => ({ text: /LOCAL-\d+-[A-Z]+/.exec(lastResult)?.[0] ?? "unknown" })],
  },
  {
    id: "web-fetch-shasum",
    category: "web",
    description: "Take a fact from a public page that never changes and nobody remembers.",
    prompts: [`Fetch ${PACKAGE_URL} and reply with the value of dist.shasum.`],
    fixtures: [],
    needs: { reachable: PACKAGE_URL },
    assertions: {
      answerIncludes: ["c84e2417581bbb8eaf2b9e3d7a122e572ab1af37"],
    },
    reference: [
      { tool: "web_fetch", input: { url: PACKAGE_URL } },
      (lastResult) => ({
        text: /"shasum":\s*"([0-9a-f]{40})"/.exec(lastResult)?.[1] ?? "unknown",
      }),
    ],
  },
];
