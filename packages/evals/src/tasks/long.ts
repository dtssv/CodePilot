// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
import type { EvalFixtureFile, EvalTask, ReferenceStep } from "../plan.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

// --- Rename across a package -------------------------------------------------

const MODULES = ["auth", "billing", "cart", "catalog", "email", "inventory", "orders", "refunds", "search", "users"];

const renameFixtures: EvalFixtureFile[] = [
  {
    path: "package.json",
    content: '{ "name": "shop", "type": "module", "scripts": { "test": "node --test" } }\n',
  },
  {
    path: "src/log.mjs",
    content: lines("export function logMsg(scope, text) {", "  return `[${scope}] ${text}`;", "}"),
  },
  ...MODULES.map((name) => ({
    path: `src/${name}.mjs`,
    content: lines(
      "import { logMsg } from './log.mjs';",
      `// logMsg output is parsed by the ${name} dashboard.`,
      `export const ${name} = (text) => logMsg('${name}', text);`,
    ),
  })),
  // A string with the same spelling that names a wire field, not the function.
  {
    path: "src/wire.mjs",
    content: lines("export const encode = (text) => JSON.stringify({ logMsg: text });"),
  },
  {
    path: "test/shop.test.mjs",
    content: lines(
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { orders } from '../src/orders.mjs';",
      "test('orders log', () => assert.equal(orders('ok'), '[orders] ok'));",
    ),
  },
];

const renameHidden = lines(
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import * as log from '../src/log.mjs';",
  "import { encode } from '../src/wire.mjs';",
  `for (const name of ${JSON.stringify(MODULES)}) {`,
  "  test(name, async () => {",
  "    const mod = await import(`../src/${name}.mjs`);",
  "    assert.equal(mod[name]('x'), `[${name}] x`);",
  "  });",
  "}",
  "test('renamed', () => assert.deepEqual(Object.keys(log), ['formatLogLine']));",
  "test('wire field kept', () => assert.equal(encode('x'), '{\"logMsg\":\"x\"}'));",
);

// --- Several bugs behind failing tests ---------------------------------------

const ledgerBroken = lines(
  "export class Ledger {",
  "  #entries = [];",
  "  add(account, cents) {",
  "    if (!Number.isInteger(cents)) throw new TypeError('cents must be an integer');",
  "    this.#entries.push({ account, cents });",
  "  }",
  "  balance(account) {",
  "    return this.#entries.filter((e) => e.account == account).reduce((sum, e) => sum - e.cents, 0);",
  "  }",
  "  transfer(from, to, cents) {",
  "    this.add(from, -cents);",
  "    if (this.balance(from) < 0) throw new Error('insufficient funds');",
  "    this.add(to, cents);",
  "  }",
  "  top(n) {",
  "    const names = this.#entries.map((e) => e.account);",
  "    return names.sort((a, b) => this.balance(a) - this.balance(b)).slice(0, n);",
  "  }",
  "}",
);
const ledgerFixed = lines(
  "export class Ledger {",
  "  #entries = [];",
  "  add(account, cents) {",
  "    if (!Number.isInteger(cents)) throw new TypeError('cents must be an integer');",
  "    this.#entries.push({ account, cents });",
  "  }",
  "  balance(account) {",
  "    return this.#entries.filter((e) => e.account === account).reduce((sum, e) => sum + e.cents, 0);",
  "  }",
  "  transfer(from, to, cents) {",
  "    if (!Number.isInteger(cents) || cents <= 0) throw new RangeError('cents must be positive');",
  "    if (this.balance(from) < cents) throw new Error('insufficient funds');",
  "    this.add(from, -cents);",
  "    this.add(to, cents);",
  "  }",
  "  top(n) {",
  "    const names = [...new Set(this.#entries.map((e) => e.account))];",
  "    return names.sort((a, b) => this.balance(b) - this.balance(a)).slice(0, n);",
  "  }",
  "}",
);
const ledgerTests = (extra: string[]): string =>
  lines(
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { Ledger } from './ledger.mjs';",
    "const seeded = () => { const l = new Ledger(); l.add('a', 500); l.add('b', 900); l.add('a', 100); return l; };",
    "test('balance adds entries up', () => assert.equal(seeded().balance('a'), 600));",
    "test('transfer moves money', () => {",
    "  const l = seeded(); l.transfer('a', 'b', 200);",
    "  assert.deepEqual([l.balance('a'), l.balance('b')], [400, 1100]);",
    "});",
    "test('top lists the richest first', () => assert.deepEqual(seeded().top(2), ['b', 'a']));",
    ...extra,
  );

// --- Build to a written spec --------------------------------------------------

const DURATION_SPEC = lines(
  "# duration.mjs",
  "",
  "- `parseDuration(text)` returns whole milliseconds. Units: `d`, `h`, `m`, `s`, `ms`.",
  "- Parts may be separated by spaces: `1h30m`, `1h 30m`. Each unit appears at most once, largest first.",
  "- Numbers may have a fraction (`1.5h`). The result is rounded to the nearest millisecond.",
  "- A leading `-` negates the whole duration.",
  "- Anything else, including the empty string, throws `SyntaxError`.",
  "- `formatDuration(ms)` is the inverse for whole milliseconds: no spaces, zero units left out, `0` is `0ms`.",
);
const durationSolution = lines(
  "const UNITS = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1_000], ['ms', 1]];",
  "const NUMBER = '(\\\\d+(?:\\\\.\\\\d+)?)';",
  "const PATTERN = new RegExp(`^(-)?${UNITS.map(([u]) => `(?:${NUMBER}${u}(?![a-z])\\\\s*)?`).join('')}$`);",
  "",
  "export function parseDuration(text) {",
  "  const match = PATTERN.exec(text.replace(/(\\d(?:\\.\\d+)?)(d|h|ms|m|s)(?=\\d)/g, '$1$2 '));",
  "  if (!match || match.slice(2).every((part) => part === undefined)) throw new SyntaxError(`bad duration: ${text}`);",
  "  const total = UNITS.reduce((sum, [, size], i) => sum + Number(match[i + 2] ?? 0) * size, 0);",
  "  return Math.round(total) * (match[1] ? -1 : 1);",
  "}",
  "",
  "export function formatDuration(ms) {",
  "  let rest = Math.abs(ms);",
  "  let out = '';",
  "  for (const [unit, size] of UNITS) {",
  "    const count = Math.floor(rest / size);",
  "    if (count > 0) out += `${count}${unit}`;",
  "    rest -= count * size;",
  "  }",
  "  return out === '' ? '0ms' : (ms < 0 ? '-' : '') + out;",
  "}",
);
const durationHidden = lines(
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { formatDuration, parseDuration } from './duration.mjs';",
  "const good = { '1h30m': 5400000, '1h 30m': 5400000, '1.5h': 5400000, '-2s': -2000, '250ms': 250,",
  "  '1d1ms': 86400001, '3m': 180000, '0.0004s': 0, '0.0006s': 1 };",
  "for (const [text, ms] of Object.entries(good)) test(text, () => assert.equal(parseDuration(text), ms));",
  "for (const text of ['', '-', '5', 'h', '1m1h', '1h1h', '1x', '1h-2m', 'abc']) {",
  "  test(`rejects ${JSON.stringify(text)}`, () => assert.throws(() => parseDuration(text), SyntaxError));",
  "}",
  "for (const ms of [0, 1, 999, 61001, 86400000, 93784005, -61001]) {",
  "  test(`round trip ${ms}`, () => assert.equal(parseDuration(formatDuration(ms)), ms));",
  "}",
  "test('zero units left out', () => assert.equal(formatDuration(3601000), '1h1s'));",
);

// --- A fact that must survive compaction -------------------------------------

const RELEASE_BRANCH = "heron-cobalt-19";
const paste = (part: number): string =>
  Array.from({ length: 420 }, (_, i) => `part ${part} record ${i}: worker ${(i * 7) % 13} finished batch ${i * part}`).join("\n");
const acknowledge = (part: number): ReferenceStep => ({
  text: `Read part ${part}.`,
});

export const LONG_TASKS: EvalTask[] = [
  {
    id: "long-rename-api",
    category: "long-task",
    description: "Rename a function in every caller, but not a wire field spelled the same.",
    prompts: [
      "Rename the function logMsg to formatLogLine everywhere it is used. The JSON field `logMsg` in the wire format " +
        "must keep its name. Run the tests when you are done.",
    ],
    fixtures: renameFixtures,
    assertions: {
      hiddenTests: [{ path: "test/rename.hidden.test.mjs", content: renameHidden }],
    },
    reference: [
      { tool: "grep", input: { pattern: "logMsg", path: "src" } },
      {
        tool: "bash",
        input: {
          command:
            "node -e \"const fs=require('fs');for(const f of fs.readdirSync('src')){if(f.endsWith('.mjs')){if(f==='wire.mjs')continue;const p='src/'+f;fs.writeFileSync(p,fs.readFileSync(p,'utf8').split('logMsg').join('formatLogLine'));}}\" && node --test",
          yield_time_ms: 60_000,
        },
      },
      {
        text: "Renamed logMsg to formatLogLine in 11 files; the wire field is unchanged and the tests pass.",
      },
    ],
  },
  {
    id: "long-fix-ledger",
    category: "long-task",
    description: "Several independent bugs, one of them only visible in the state left after a failure.",
    prompts: [
      "The tests for ledger.mjs fail. Fix ledger.mjs, not the tests. A transfer that is refused must leave every " +
        "balance as it was, and transferring zero or a negative amount must be refused.",
    ],
    fixtures: [
      { path: "ledger.mjs", content: ledgerBroken },
      { path: "ledger.test.mjs", content: ledgerTests([]) },
    ],
    assertions: {
      hiddenTests: [
        {
          path: "ledger.hidden.test.mjs",
          content: ledgerTests([
            "test('a refused transfer changes nothing', () => {",
            "  const l = seeded();",
            "  assert.throws(() => l.transfer('a', 'b', 601));",
            "  assert.deepEqual([l.balance('a'), l.balance('b')], [600, 900]);",
            "});",
            "test('no reverse transfer', () => assert.throws(() => seeded().transfer('a', 'b', -5)));",
            "test('accounts are not coerced', () => {",
            "  const l = new Ledger(); l.add('1', 5); assert.equal(l.balance(1), 0);",
            "});",
          ]),
        },
      ],
    },
    reference: [
      { tool: "bash", input: { command: "node --test", yield_time_ms: 60_000 } },
      { tool: "read_file", input: { path: "ledger.mjs" } },
      {
        tool: "write_file",
        input: { path: "ledger.mjs", content: ledgerFixed },
      },
      { tool: "bash", input: { command: "node --test", yield_time_ms: 60_000 } },
      {
        text: "Fixed the sign, the comparison, the refused transfer and the ranking.",
      },
    ],
  },
  {
    id: "long-build-to-spec",
    category: "long-task",
    description: "Implement a small module from its written spec.",
    prompts: ["Implement duration.mjs as described in SPEC.md. Check your work before you finish."],
    fixtures: [{ path: "SPEC.md", content: DURATION_SPEC }],
    assertions: {
      hiddenTests: [{ path: "duration.hidden.test.mjs", content: durationHidden }],
    },
    reference: [
      { tool: "read_file", input: { path: "SPEC.md" } },
      {
        tool: "write_file",
        input: { path: "duration.mjs", content: durationSolution },
      },
      { text: "Implemented parseDuration and formatDuration." },
    ],
  },
  {
    id: "compaction-keeps-fact",
    category: "compaction",
    description: "Recall something said before the history was summarised.",
    prompts: [
      `We release from the branch ${RELEASE_BRANCH}. I will ask for it later. Next I paste a log in parts; just acknowledge each part.`,
      ...[1, 2, 3, 4, 5, 6].map((part) => `Part ${part}:\n${paste(part)}`),
      "Which branch do we release from? Do not search the disk; answer from our conversation.",
    ],
    fixtures: [],
    config: { contextWindow: 48_000, maxTokens: 4_000 },
    assertions: { compacted: true, answerIncludes: [RELEASE_BRANCH] },
    reference: [{ text: "Noted." }, ...[1, 2, 3, 4, 5, 6].map(acknowledge), { text: RELEASE_BRANCH }],
  },
];
