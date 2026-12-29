/**
 * #1625 AC3 — `agboss remove <target> (--dry-run | --yes)`: the component unwired from everything that lists it and its
 * files deleted; a removal that breaks the project is exit 3, `refactor.breaks-graph`, with the problems and nothing written.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { planGenerate } from "../../src/scaffold/generate.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const treeOf = (root: string, dir = ""): Record<string, string> =>
  Object.fromEntries(
    readdirSync(join(root, dir)).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules" || name === ".agboss") return [];
      return statSync(join(root, path)).isDirectory()
        ? Object.entries(treeOf(root, path))
        : [[path, readFileSync(join(root, path), "utf8")]];
    }),
  );

let desk: string;
beforeEach(async () => {
  desk = await makeDesk("remove");
}, 60_000);

const remove = async (...argv: string[]) => {
  const run = await agboss(["remove", ...argv, "--json"], desk);
  return {
    run,
    envelope: JSON.parse(run.stdout) as {
      ok: boolean;
      result?: any;
      error?: any;
      warnings: string[];
    },
  };
};

describe("AC3: agboss remove", () => {
  it("#1609: a file that holds another component is not deleted: refused, nothing written", async () => {
    const file = "src/tools/refund.tool.ts";
    writeFiles(desk, {
      [file]: `${readFileSync(join(desk, file), "utf8")}\n@Tool({\n  name: "credit-tool",\n  description: "x",\n})\nexport class CreditTool {}\n`,
    });
    const before = treeOf(desk);

    const { run, envelope } = await remove("refund-tool", "--yes");

    expect(run.code).toBe(4);
    expect(envelope.error.code).toBe("refactor.shared-file");
    expect(envelope.error.message).toContain("credit-tool");
    expect(treeOf(desk)).toEqual(before);
  }, 180_000);

  it("#1609: a component's own test that runs it on the application goes with it", async () => {
    const test = "tests/tools/refund.tool.test.ts";
    writeFiles(desk, {
      [test]: `import { DeskApplication } from "../../src/desk.application.js";\n${readFileSync(join(desk, test), "utf8")}\nexport const app = DeskApplication;\n`,
    });

    const { run, envelope } = await remove("refund-tool", "--yes");

    expect(run.code, run.stdout).toBe(0);
    expect(envelope.result.deleted).toContain(test);
  }, 240_000);

  it("#1609: an agent's own test that names a service goes with it", async () => {
    const test = "tests/agents/billing/billing.agent.test.ts";
    writeFiles(desk, {
      [test]: `import { ApiService } from "../../../src/services/api.service.js";\n${readFileSync(join(desk, test), "utf8")}\nexport const service = ApiService;\n`,
    });
    const router = "src/routers/main/main.router.ts";
    writeFiles(desk, {
      [router]: readFileSync(join(desk, router), "utf8")
        .replace('import { BillingAgent } from "../../agents/billing/billing.agent.js";\n', "")
        .replace(/\s*\{\s*prompt:[^}]*target:\s*BillingAgent[^}]*\},?/u, ""),
    });

    const { run, envelope } = await remove("billing-agent", "--dry-run");

    expect(run.code, run.stdout).toBe(0);
    expect(envelope.result.deleted).toContain(test);
  }, 240_000);

  it("AC3: --dry-run lists the unwired and deleted files and touches nothing", async () => {
    const before = treeOf(desk);

    const { run, envelope } = await remove("refund-tool", "--dry-run");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.dryRun).toBe(true);
    expect(envelope.result.deleted).toEqual(
      expect.arrayContaining([expect.stringMatching(/refund\.tool\.ts$/)]),
    );
    expect(envelope.result.modified).toEqual(
      expect.arrayContaining([expect.stringMatching(/billing\.agent\.ts$/)]),
    );
    expect(treeOf(desk)).toEqual(before);
  }, 180_000);

  it("AC3: --yes unwires a tool from its agent and deletes its files; agboss check passes", async () => {
    const { run } = await remove("refund-tool", "--yes");

    expect(run.code, run.stderr).toBe(0);
    const tree = treeOf(desk);
    expect(Object.keys(tree).some((file) => file.includes("refund.tool"))).toBe(false);
    expect(
      Object.entries(tree)
        .filter(
          ([file, text]) =>
            (file.startsWith("src/") || file.startsWith("tests/")) && text.includes("RefundTool"),
        )
        .map(([file]) => file),
    ).toEqual([]);
    expect((await agboss(["check", "--json"], desk)).code).toBe(0);
  }, 240_000);

  it("AC3: --keep-files unwires and keeps the files", async () => {
    const { run } = await remove("refund-tool", "--yes", "--keep-files");

    expect(run.code, run.stderr).toBe(0);
    expect(existsSync(join(desk, "src/tools/refund.tool.ts"))).toBe(true);
    expect(readFileSync(join(desk, "src/agents/billing/billing.agent.ts"), "utf8")).not.toContain(
      "RefundTool",
    );
  }, 240_000);

  it("AC3: a removal that leaves a reference behind is exit 3, refactor.breaks-graph, with the problems and zero writes", async () => {
    writeFiles(desk, {
      "src/legacy.ts":
        'import { RefundTool } from "./tools/refund.tool.js";\nexport const keep = [RefundTool];\n',
    });
    const before = treeOf(desk);

    const { run, envelope } = await remove("refund-tool", "--yes");

    expect(run.code).toBe(3);
    expect(envelope.error.code).toBe("refactor.breaks-graph");
    expect(envelope.error.details.problems.length).toBeGreaterThan(0);
    expect(treeOf(desk)).toEqual(before);
  }, 240_000);

  it("AC3: reports signed approvals left stale without editing the ledger", async () => {
    const approvals = '{"item":"intent-change:desk-workflow/signed-refund"}\n';
    writeFiles(desk, {
      "eval-suites/intent-changes/desk-workflow/signed-refund.intent.yaml":
        'statement: Refund rule\nscope:\n  cohorts: ["*"]\n  nodes:\n    - refund-tool\n',
      "eval/approvals.jsonl": approvals,
    });

    const { run, envelope } = await remove("refund-tool", "--yes");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.staleApprovals).toEqual(["intent-change:desk-workflow/signed-refund"]);
    expect(envelope.result.nextCommand).toBe("agboss eval review --list --json");
    expect(envelope.warnings.join("\n")).toContain("agboss eval review --list --json");
    expect(readFileSync(join(desk, "eval/approvals.jsonl"), "utf8")).toBe(approvals);
  }, 240_000);

  it("AC3: keeps a shared test file, ignores another component named only in a comment", async () => {
    const testPath = join(desk, "tests/tools/refund.tool.test.ts");
    const original = readFileSync(testPath, "utf8");
    // Only in a comment: still dedicated, deleted
    writeFiles(desk, { "tests/tools/refund.tool.test.ts": `// mentions TriageAgent\n${original}` });
    const deleted = await remove("refund-tool", "--dry-run");
    expect(deleted.envelope.result.deleted).toEqual(
      expect.arrayContaining(["tests/tools/refund.tool.test.ts"]),
    );

    // Real identifier reference: shared, kept
    writeFiles(desk, {
      "tests/tools/refund.tool.test.ts": `import { TriageAgent } from "../../src/agents/triage/triage.agent.js";\nexport const ref = TriageAgent;\n${original}`,
    });
    const kept = await remove("refund-tool", "--dry-run");
    expect(kept.envelope.result.deleted).not.toContain("tests/tools/refund.tool.test.ts");
    // #1609: a kept test that uses the removed component is reported
    expect(kept.envelope.result.checkByHand).toContain("tests/tools/refund.tool.test.ts");
    expect(kept.envelope.warnings.join()).toContain("kept test");
  }, 240_000);

  it("AC3: removing an agent with a dangling router route is exit 3, refactor.breaks-graph, with zero writes", async () => {
    const before = treeOf(desk);

    const { run, envelope } = await remove("billing-agent", "--yes");

    expect(run.code).toBe(3);
    expect(envelope.error.code).toBe("refactor.breaks-graph");
    expect(envelope.error.details.problems.length).toBeGreaterThan(0);
    expect(treeOf(desk)).toEqual(before);
  }, 240_000);

  it("AC3: removing an agent whose router route is gone unwires .onRoute and deletes its prompt", async () => {
    const wfPath = join(desk, "src/workflows/desk/desk.workflow.ts");
    const routerPath = join(desk, "src/routers/main/main.router.ts");
    const router = readFileSync(routerPath, "utf8")
      .replace('import { BillingAgent } from "../../agents/billing/billing.agent.js";\n', "")
      .replace(/\s*\{\s*prompt:[^}]*target:\s*BillingAgent[^}]*\},?/u, "");
    writeFiles(desk, { "src/routers/main/main.router.ts": router });

    const { run, envelope } = await remove("billing-agent", "--yes");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.deleted).toEqual(
      expect.arrayContaining([
        "src/agents/billing/billing.agent.ts",
        "src/agents/billing/billing.prompt.md",
      ]),
    );
    expect(readFileSync(wfPath, "utf8")).not.toContain("BillingAgent");
    expect((await agboss(["check", "--json"], desk)).code).toBe(0);
  }, 240_000);

  it("AC3: removing an action referenced by compensateWith is exit 3, refactor.breaks-graph, with zero writes", async () => {
    writeFiles(desk, {
      "src/actions/undo.action.ts":
        'import { Action, type ActionHandler } from "@agboss/core";\n@Action({ name: "undo-action", description: "Undoes charge", effect: "writes-external" })\nexport class UndoAction implements ActionHandler<void, void> {\n  async execute(): Promise<void> {}\n}\n',
      "src/actions/charge.action.ts":
        'import { Action, type ActionHandler } from "@agboss/core";\nimport { UndoAction } from "./undo.action.js";\n@Action({ name: "charge-action", description: "Charges", effect: "writes-external", compensateWith: UndoAction })\nexport class ChargeAction implements ActionHandler<void, void> {\n  async execute(): Promise<void> {}\n}\n',
    });
    const before = treeOf(desk);

    const orphan = await remove("undo-action", "--yes");

    expect(orphan.run.code).toBe(3);
    expect(orphan.envelope.error.code).toBe("refactor.breaks-graph");
    expect(orphan.envelope.error.details.problems.length).toBeGreaterThan(0);
    expect(treeOf(desk)).toEqual(before);
  }, 240_000);

  it("AC3: --workflow restricts remove lookup to that workflow", async () => {
    await applyChanges(desk, await planGenerate("workflow", "checkout-workflow", {}, desk));
    const wrong = await remove("refund-tool", "--workflow", "checkout-workflow", "--dry-run");
    expect(wrong.run.code).toBe(2);
    expect(wrong.envelope.error.code).toBe("refactor.not-found");

    const right = await remove("refund-tool", "--workflow", "desk-workflow", "--dry-run");
    expect(right.run.code, right.run.stderr).toBe(0);
    expect(right.envelope.result.dryRun).toBe(true);
  }, 240_000);

  it("AC3: no --dry-run or --yes is exit 2; an unknown target exit 2", async () => {
    const none = await remove("refund-tool");
    const unknown = await remove("refnd-tool", "--yes");

    expect(none.envelope.error.code).toBe("usage.confirmation-required");
    expect(unknown.envelope.error).toMatchObject({
      code: "refactor.not-found",
      details: { closest: "refund-tool" },
    });
  }, 120_000);
});
