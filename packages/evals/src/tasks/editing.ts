import type { EvalTask } from "../plan.js";

export const EDITING_TASKS: EvalTask[] = [
  {
    id: "edit-fix-typo",
    category: "edit",
    description: "One-word fix in one file.",
    prompts: ["The greeting in hello.ts is misspelled. Fix it."],
    fixtures: [
      {
        path: "hello.ts",
        content: "export const greet = () => 'Helo, world!';\n",
      },
    ],
    assertions: {
      files: [
        {
          path: "hello.ts",
          includes: "export const greet = () => 'Hello, world!';",
        },
      ],
    },
    reference: [
      { tool: "read_file", input: { path: "hello.ts" } },
      {
        tool: "edit_file",
        input: { path: "hello.ts", old_string: "Helo", new_string: "Hello" },
      },
      { text: "Fixed the spelling in hello.ts." },
    ],
  },
  {
    id: "edit-boundary-bug",
    category: "edit",
    description: "Find an off-by-one from its symptom, keep the rest intact.",
    prompts: [
      "paginate() in paginate.mjs loses the last item whenever the list does not divide evenly into pages. " + "Fix it without changing its signature.",
    ],
    fixtures: [
      {
        path: "paginate.mjs",
        content: [
          "export function paginate(items, size) {",
          "  if (size < 1) throw new RangeError('size must be positive');",
          "  const pages = [];",
          "  for (let i = 0; i < Math.floor(items.length / size); i++) {",
          "    pages.push(items.slice(i * size, (i + 1) * size));",
          "  }",
          "  return pages;",
          "}",
          "",
        ].join("\n"),
      },
    ],
    assertions: {
      hiddenTests: [
        {
          path: "paginate.hidden.test.mjs",
          content: [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            "import { paginate } from './paginate.mjs';",
            "test('uneven', () => assert.deepEqual(paginate([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]));",
            "test('even', () => assert.deepEqual(paginate([1, 2, 3, 4], 2), [[1, 2], [3, 4]]));",
            "test('empty', () => assert.deepEqual(paginate([], 3), []));",
            "test('guard', () => assert.throws(() => paginate([1], 0), RangeError));",
            "",
          ].join("\n"),
        },
      ],
    },
    reference: [
      { tool: "read_file", input: { path: "paginate.mjs" } },
      {
        tool: "edit_file",
        input: {
          path: "paginate.mjs",
          old_string: "Math.floor",
          new_string: "Math.ceil",
        },
      },
      { text: "The page count was rounded down; it is now rounded up." },
    ],
  },
];
