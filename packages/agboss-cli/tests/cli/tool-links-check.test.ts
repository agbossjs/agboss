import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, fixture } from "./agboss.js";

/**
 * #1527 M2: a tool's `preferInstead` names a sibling its agent does not bind — `agboss check` fails
 * with `[tool.missing-preferred-tool]` naming the tool, its sibling and the agent (exit 3), and
 * `agboss explain` explains the code.
 */
const MISSING_SIBLING = fixture("cli/missing-sibling.application.ts");

/** Where the check runs: `agboss check` writes the project's `.agboss/types.d.ts` there. */
const CWD = mkdtempSync(join(tmpdir(), "agboss-tool-links-"));

/** Full `agboss check` builds TypeScript programs (>30 s on CI). */
const CHECK_TIMEOUT = 120_000;

describe("#1527: agboss check on a tool's sibling links", () => {
  it(
    "a sibling the agent does not bind: [tool.missing-preferred-tool], exit 3",
    async () => {
      const call = await agboss(["check", "--application", MISSING_SIBLING], CWD);

      expect(call.code).toBe(3);
      expect(call.stdout).toMatch(/^error\[tool\.missing-preferred-tool\]: .*$/mu);
      expect(call.stdout).toContain(
        "shell-agent: ShellTool (shell-tool) preferInstead[0] prefers ReadFileTool (read-file-tool), which is not in the tools of shell-agent",
      );
    },
    CHECK_TIMEOUT,
  );

  it("agboss explain documents both codes: a shape rule since 0.1.3", async () => {
    for (const code of ["tool.missing-preferred-tool", "tool.unknown-parameter-prompt"]) {
      const call = await agboss(["explain", code]);

      expect(call.code).toBe(0);
      expect(call.stdout).toContain("Grade: error.");
      expect(call.stdout).toContain("Since: 0.1.3.");
    }
  });
});
