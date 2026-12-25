/**
 * #1625 second-look fixes: fail-closed order in remove/rename, refusing remove --workflow on a shared component,
 * naming aliased/default imports in checkByHand, checking every ancestor segment for symlinks, and refusing symlinked
 * cassettes instead of skipping them silently.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { renameInCassettes } from "../../src/refactor/rename-data.js";
import { refuseSymlink, safeWalk } from "../../src/refactor/safe-fs.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

describe("#1625 second-look fixes", () => {
  it("P1: remove --yes refuses a corrupt ledger before deleting or modifying any file", async () => {
    const desk = await makeDesk("remove-ledger-order");
    writeFiles(desk, {
      "eval/approvals.jsonl": "{corrupt\n",
    });

    const res = await agboss(["remove", "refund-tool", "--yes", "--json"], desk);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      error: { code: "refactor.ledger-invalid" },
    });
    expect(existsSync(join(desk, "src/tools/refund.tool.ts"))).toBe(true);
    expect(readFileSync(join(desk, "src/agents/billing/billing.agent.ts"), "utf8")).toContain(
      "RefundTool",
    );
  }, 180_000);

  it("P1: rename --yes refuses a corrupt ledger before moving or modifying any file even with no intents", async () => {
    const desk = await makeDesk("rename-ledger-order");
    writeFiles(desk, {
      "eval/approvals.jsonl": "{corrupt\n",
    });

    const res = await agboss(["rename", "billing-agent", "invoice-agent", "--yes", "--json"], desk);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      error: { code: "refactor.ledger-invalid" },
    });
    expect(existsSync(join(desk, "src/agents/billing/billing.agent.ts"))).toBe(true);
    expect(existsSync(join(desk, "src/agents/billing/invoice.agent.ts"))).toBe(false);
  }, 180_000);

  it("P2-2: remove --workflow refuses when the component is also used outside that workflow", async () => {
    const desk = await makeDesk("remove-shared-component");
    writeFiles(desk, {
      "src/other/other.agent.ts": [
        'import { Agent } from "@agboss/core";',
        'import { RefundTool } from "../tools/refund.tool.js";',
        '@Agent({ name: "other-agent", description: "other", prompt: "other", model: "m", maxTokens: 100, tools: [RefundTool] })',
        "export class OtherAgent {}",
        "",
      ].join("\n"),
    });

    const res = await agboss(
      ["remove", "refund-tool", "--workflow", "desk-workflow", "--yes", "--json"],
      desk,
    );
    expect(res.code).toBe(3);
    const envelope = JSON.parse(res.stdout) as {
      error?: { code: string; message: string; details?: { files?: string[] } };
    };
    expect(envelope.error?.message).toContain("src/other/other.agent.ts");
    expect(existsSync(join(desk, "src/tools/refund.tool.ts"))).toBe(true);
    expect(readFileSync(join(desk, "src/other/other.agent.ts"), "utf8")).toContain("RefundTool");
  }, 180_000);

  it("P2-3: rename and remove list aliased and default imports in checkByHand", async () => {
    const desk = await makeDesk("aliased-import");
    writeFiles(desk, {
      "tests/aliased/refund-alias.test.ts": [
        'import { RefundTool as CustomRefund } from "../../src/tools/refund.tool.js";',
        "export const used = CustomRefund;",
        "",
      ].join("\n"),
      "src/tools/note.tool.ts": [
        'import { Tool } from "@agboss/core";',
        '@Tool({ name: "note-tool", description: "note" })',
        "export class NoteTool {}",
        "export default NoteTool;",
        "",
      ].join("\n"),
      "tests/aliased/note-default.test.ts": [
        'import MyNote from "../../src/tools/note.tool.js";',
        "export const used = MyNote;",
        "",
      ].join("\n"),
    });

    const renamed = await agboss(
      ["rename", "refund-tool", "payback-tool", "--dry-run", "--json"],
      desk,
    );
    expect(renamed.code, renamed.stdout).toBe(0);
    expect(JSON.parse(renamed.stdout).result.checkByHand).toEqual(
      expect.arrayContaining(["tests/aliased/refund-alias.test.ts"]),
    );

    const removed = await agboss(["remove", "refund-tool", "--dry-run", "--json"], desk);
    expect(JSON.parse(removed.stdout).result.checkByHand ?? []).toEqual(
      expect.arrayContaining(["tests/aliased/refund-alias.test.ts"]),
    );

    const defaultRenamed = await agboss(
      ["rename", "note-tool", "memo-tool", "--dry-run", "--json"],
      desk,
    );
    expect(defaultRenamed.code, defaultRenamed.stdout).toBe(0);
    expect(JSON.parse(defaultRenamed.stdout).result.checkByHand).toEqual(
      expect.arrayContaining(["tests/aliased/note-default.test.ts"]),
    );

    const defaultRemoved = await agboss(["remove", "note-tool", "--dry-run", "--json"], desk);
    expect(JSON.parse(defaultRemoved.stdout).result.checkByHand ?? []).toEqual(
      expect.arrayContaining(["tests/aliased/note-default.test.ts"]),
    );
  }, 180_000);

  it("P2-4: safeWalk and refuseSymlink check every path prefix from root, and symlinked cassettes are refused", () => {
    const ancestorRoot = freshRoot("ancestor-symlink");
    mkdirSync(join(ancestorRoot, "alt-suites/intent-changes"), { recursive: true });
    symlinkSync(join(ancestorRoot, "alt-suites"), join(ancestorRoot, "eval-suites"));

    expect(() => safeWalk(ancestorRoot, "eval-suites/intent-changes")).toThrow(/eval-suites/u);
    expect(() => {
      refuseSymlink(ancestorRoot, join(ancestorRoot, "eval-suites/intent-changes/a.intent.yaml"));
    }).toThrow(/eval-suites/u);

    const cassetteRoot = freshRoot("cassette-symlink");
    writeFiles(cassetteRoot, {
      "real.cassette.json": JSON.stringify({ version: 2, interactions: [] }),
    });
    symlinkSync(join(cassetteRoot, "real.cassette.json"), join(cassetteRoot, "link.cassette.json"));
    expect(() =>
      renameInCassettes(new VirtualWorkspace(cassetteRoot), "old-tool", "new-tool"),
    ).toThrow(/link\.cassette\.json/u);

    const unrelatedRoot = freshRoot("unrelated-symlink");
    mkdirSync(join(unrelatedRoot, ".venv/bin"), { recursive: true });
    mkdirSync(join(unrelatedRoot, "tests"), { recursive: true });
    writeFiles(unrelatedRoot, {
      "target.txt": "x",
      "tests/ok.cassette.json": JSON.stringify({ version: 2, interactions: [] }),
    });
    symlinkSync(join(unrelatedRoot, "target.txt"), join(unrelatedRoot, ".venv/bin/python"));
    symlinkSync(join(unrelatedRoot, "target.txt"), join(unrelatedRoot, "tests/other-link.txt"));
    expect(() =>
      renameInCassettes(new VirtualWorkspace(unrelatedRoot), "old-tool", "new-tool"),
    ).not.toThrow();
  });

  it("third-look P2-1: remove --workflow allows app file, workflow helpers, and eval suites, and refuses aliased outside callers", async () => {
    const allowedDesk = await makeDesk("remove-wf-allowed");
    writeFiles(allowedDesk, {
      "src/agents/billing/billing.helper.ts": [
        'import { RefundTool } from "../../tools/refund.tool.js";',
        "export const helperRef = RefundTool;",
        "",
      ].join("\n"),
      "src/workflows/desk/desk.workflow.ts":
        readFileSync(join(allowedDesk, "src/workflows/desk/desk.workflow.ts"), "utf8").replace(
          "import { BillingAgent }",
          'import { helperRef } from "../../agents/billing/billing.helper.js";\nimport { BillingAgent }',
        ) + "\nexport const deskHelper = helperRef;\n",
      "eval-suites/desk-check.eval-suite.ts": [
        'import { RefundTool } from "../src/tools/refund.tool.js";',
        "export const suiteRef = RefundTool;",
        "",
      ].join("\n"),
    });
    const allowed = await agboss(
      ["remove", "refund-tool", "--workflow", "desk-workflow", "--dry-run", "--json"],
      allowedDesk,
    );
    expect(allowed.stdout).not.toContain("also used outside workflow desk-workflow");

    const aliasedDesk = await makeDesk("remove-wf-aliased-outside");
    writeFiles(aliasedDesk, {
      "src/other/other-alias.agent.ts": [
        'import { Agent } from "@agboss/core";',
        'import { RefundTool as CustomRefund } from "../tools/refund.tool.js";',
        '@Agent({ name: "other-alias-agent", description: "other", prompt: "other", model: "m", maxTokens: 100, tools: [CustomRefund] })',
        "export class OtherAliasAgent {}",
        "",
      ].join("\n"),
    });
    const refused = await agboss(
      ["remove", "refund-tool", "--workflow", "desk-workflow", "--yes", "--json"],
      aliasedDesk,
    );
    expect(refused.code).toBe(3);
    expect(JSON.parse(refused.stdout).error?.message).toContain("src/other/other-alias.agent.ts");
  }, 180_000);
});
