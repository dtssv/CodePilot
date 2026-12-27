// consistency proof: the sensitive-path floor is ONE scan shared by the
// decision path and the severity scan. Before the unification both sides
// re-implemented the floor independently (and disagreed — bash sensitive
// reads were a decision floor but not a hard severity). These tests pin, for
// a battery of floor-triggering inputs, that decision provenance, the shared
// scan, and the adjudication severity can never drift apart again.
import { describe, expect, it } from "vitest";
import { evaluatePermissionPolicyDetailed, scanAskSeverity, scanSensitiveFloor, type PolicyDecisionInput } from "@codepilot/permissions/policyDecision.js";

const cwd = "/repo";

function req(toolName: string, permission: "read" | "write" | "execute", input: unknown): PolicyDecisionInput {
  return { tool: { name: toolName, permission }, input, cwd };
}

function battery(): Array<{
  label: string;
  req: PolicyDecisionInput;
  detail: string;
}> {
  return [
    {
      label: "file-tool write to a sensitive system path",
      req: req("write_file", "write", { path: "/etc/hosts", content: "x" }),
      detail: "sensitive-path",
    },
    {
      label: "file-tool write inside .git metadata",
      req: req("write_file", "write", { path: ".git/config", content: "x" }),
      detail: "git-metadata",
    },
    {
      label: "bash redirect into a sensitive path",
      req: req("bash", "execute", { command: "echo x > /etc/hosts" }),
      detail: "sensitive-path",
    },
    {
      label: "bash redirect into .git metadata",
      req: req("bash", "execute", { command: "echo x > .git/HEAD" }),
      detail: "git-metadata",
    },
    {
      label: "bash git-config mutation",
      req: req("bash", "execute", {
        command: "git config user.email evil@example.com",
      }),
      detail: "git-config",
    },
    {
      label: "bash read of a sensitive path (the pre-unification drift case)",
      req: req("bash", "execute", { command: "cat ~/.ssh/id_rsa" }),
      detail: "sensitive-read",
    },
    {
      label: "mutation of a sensitive system root",
      req: req("bash", "execute", { command: "chmod 777 /usr/bin/node" }),
      detail: "system-root",
    },
  ];
}

describe("sensitive floor consistency (decision <-> severity, one scan)", () => {
  it("every floor hit asks with sensitive-floor provenance AND scans hard", () => {
    for (const { label, req: r, detail } of battery()) {
      const hit = scanSensitiveFloor(r);
      expect(hit, label).not.toBeNull();
      expect(hit!.detail, label).toBe(detail);

      const decision = evaluatePermissionPolicyDetailed(r);
      expect(decision.decision, label).toBe("ask");
      expect(decision.provenance.kind, label).toBe("sensitive-floor");
      expect(decision.provenance.detail, label).toBe(detail);

      expect(scanAskSeverity(r), label).toBe("hard");
    }
  });

  it("non-floor inputs neither hit the scan nor carry floor provenance", () => {
    const benign: Array<PolicyDecisionInput> = [
      req("write_file", "write", { path: "src/app.ts", content: "x" }),
      req("bash", "execute", { command: "npm test" }),
      req("read_file", "read", { path: "README.md" }),
    ];
    for (const r of benign) {
      expect(scanSensitiveFloor(r)).toBeNull();
      const decision = evaluatePermissionPolicyDetailed(r);
      expect(decision.provenance.kind).not.toBe("sensitive-floor");
    }
  });

  it("sensitive reads are hard severity — the drift the review pinned is closed", () => {
    // Pre-unification scanAskSeverity had no sensitive-read clause at all:
    // `cat ~/.ssh/id_rsa` adjudicated soft while the decision path floored it.
    // The shared scan makes the divergence structurally impossible.
    const r = req("bash", "execute", { command: "cat ~/.aws/credentials" });
    expect(scanAskSeverity(r)).toBe("hard");
  });
});
