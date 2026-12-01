import { describe, expect, it } from "vitest";

import { reconcileRemoteSelection } from "../src/components/settings/panelHelpers.js";

describe("reconcileRemoteSelection", () => {
  it("drops models missing from the fetched list and repairs model defaults", () => {
    expect(
      reconcileRemoteSelection(
        ["current-model", "removed-model"],
        "removed-model",
        "removed-model",
        [{ id: "current-model" }, { id: "new-model" }],
      ),
    ).toEqual({
      enabled: ["current-model"],
      defaultModel: "current-model",
      smallModel: "",
    });
  });

  it("keeps selections that are still available", () => {
    expect(
      reconcileRemoteSelection(
        ["current-model", "small-model"],
        "current-model",
        "small-model",
        [{ id: "current-model" }, { id: "small-model" }, { id: "new-model" }],
      ),
    ).toEqual({
      enabled: ["current-model", "small-model"],
      defaultModel: "current-model",
      smallModel: "small-model",
    });
  });

  it("clears all selections when the fetched list is empty", () => {
    expect(reconcileRemoteSelection(["removed-model"], "removed-model", "removed-model", [])).toEqual({
      enabled: [],
      defaultModel: "",
      smallModel: "",
    });
  });
});
