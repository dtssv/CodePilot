import { fileURLToPath } from "node:url";
import leaf from "../../scripts/vitest-leaf.config.mjs";

export default {
  ...leaf,
  test: {
    ...leaf.test,
    setupFiles: [...(leaf.test?.setupFiles ?? []), fileURLToPath(new URL("./test/setup.ts", import.meta.url))],
  },
};
