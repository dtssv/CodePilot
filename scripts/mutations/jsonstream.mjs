// Mutation records for the streaming JSON parser. The close event is the
// finality signal every consumer keys authoritative behavior on; losing it
// must surface as never-closing members in the tracker tests. The __proto__
// guard keeps member writes from mutating object prototypes.

export default [
  {
    name: "string-close-never-reported",
    file: "packages/jsonstream/src/streamingJson.ts",
    find: '    if (open.path !== undefined) this.#report({ kind: "close", path: open.path });',
    replace: "    void open;",
    test: "packages/jsonstream/test/streamingJson.test.ts",
    expectFail: "closes a string when its quote arrives",
  },
  {
    name: "proto-member-written-to-prototype",
    file: "packages/jsonstream/src/streamingJson.ts",
    find: '  if (key === "__proto__") {',
    replace: '  if (false && key === "__proto__") {',
    test: "packages/jsonstream/test/streamingJson.test.ts",
    expectFail: "stores __proto__ as an own member",
  },
];
