/**
 * #1625 review fixes: symbol-scoped rename/remove across workflows sharing a name, fail-closed corrupt ledger/cassette,
 * RFC 8785 canonical JSON, tool_calls[].name stale check, exact staleForRemoval before unwire, dot-boundary renamedPath,
 * symlink refusal in walk & transaction, and barrel-safe targetsInWorkflow.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openProjectSource } from "../../src/cli/project-source.js";
import { renamedPath } from "../../src/refactor/moves.js";
import { ledgerItemsOf, renameInCassettes } from "../../src/refactor/rename-data.js";
import { applyWorkspace } from "../../src/refactor/transaction.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { targetsOf } from "../../src/targets/component-targets.js";
import { targetsInWorkflow } from "../../src/targets/workflow-scope.js";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const INTENT = (workflow: string, id: string, node: string): string =>
  `id: ${id}\nworkflow: ${workflow}\nstatement: Rule\nscope:\n  cohorts: ["*"]\n  nodes:\n    - ${node}\n`;

/** Two workflows in one project sharing `shared-agent` / `SharedAgent`, each with its own test file. */
function makeSharedPair(prefix: string): string {
  const root = freshRoot(prefix);
  writeFiles(root, {
    "package.json": JSON.stringify({
      name: "shared-pair",
      type: "module",
      agboss: { application: "src/app.application.ts" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        experimentalDecorators: true,
      },
      include: ["src/**/*.ts", "tests/**/*.ts", "eval-suites/**/*.ts"],
    }),
    "src/shared-helper.ts": "export const helper = 1;\n",
    "src/a/shared.agent.ts": [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "shared-agent", description: "alpha", prompt: "alpha", model: "m", maxTokens: 100 })',
      "export class SharedAgent {}",
      "",
    ].join("\n"),
    "src/b/shared.agent.ts": [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "shared-agent", description: "beta", prompt: "beta", model: "m", maxTokens: 100 })',
      "export class SharedAgent {}",
      "",
    ].join("\n"),
    "src/a/a.workflow.ts": [
      'import { Workflow } from "@agboss/core";',
      'import { helper } from "../index.js";',
      'import { SharedAgent } from "./shared.agent.js";',
      '@Workflow({ name: "alpha-workflow", version: "1", flow: [] })',
      "export class AlphaWorkflow { ref = SharedAgent; h = helper; }",
      "",
    ].join("\n"),
    "src/b/b.workflow.ts": [
      'import { Workflow } from "@agboss/core";',
      'import { SharedAgent } from "./shared.agent.js";',
      '@Workflow({ name: "beta-workflow", version: "1", flow: [] })',
      "export class BetaWorkflow { ref = SharedAgent; }",
      "",
    ].join("\n"),
    "src/index.ts": [
      'export { helper } from "./shared-helper.js";',
      'export { SharedAgent as BetaSharedAgent } from "./b/shared.agent.js";',
      "",
    ].join("\n"),
    "src/app.application.ts": [
      'import { Application } from "@agboss/core";',
      'import { AlphaWorkflow } from "./a/a.workflow.js";',
      'import { BetaWorkflow } from "./b/b.workflow.js";',
      '@Application({ name: "pair-app", version: "1", workflows: [AlphaWorkflow, BetaWorkflow] })',
      "export class PairApp {}",
      "",
    ].join("\n"),
    "tests/a/shared.agent.test.ts":
      'import { SharedAgent } from "../../src/a/shared.agent.js";\nexport const a = SharedAgent;\n',
    "tests/b/shared.agent.test.ts":
      'import { SharedAgent } from "../../src/b/shared.agent.js";\nexport const b = SharedAgent;\n',
  });
  return root;
}

describe("#1625 review fixes", () => {
  it("P2-5: renamedPath checks a dot boundary, not a bare prefix", () => {
    expect(renamedPath("src/a/billing.agent.ts", "bill", "invoice")).toBe("src/a/billing.agent.ts");
    expect(renamedPath("src/a/bill.agent.ts", "bill", "invoice")).toBe("src/a/invoice.agent.ts");
  });

  it("P2-9: targetsInWorkflow follows imported names through a barrel, not unrelated re-exports", () => {
    const root = makeSharedPair("barrel-scope");
    const project = openProjectSource({
      root,
      files: [
        "src/shared-helper.ts",
        "src/a/shared.agent.ts",
        "src/b/shared.agent.ts",
        "src/a/a.workflow.ts",
        "src/b/b.workflow.ts",
        "src/index.ts",
        "src/app.application.ts",
      ],
    });
    const scoped = targetsInWorkflow(project, targetsOf(project), "alpha-workflow", "x");
    expect(scoped.map((one) => one.file).sort()).toEqual([
      "src/a/a.workflow.ts",
      "src/a/shared.agent.ts",
    ]);
  });

  it("P1-2: ledgerItemsOf fails closed naming the file and line number on corrupt JSONL", () => {
    const root = freshRoot("corrupt-ledger");
    writeFiles(root, {
      "eval/approvals.jsonl": '{"item":"ok"}\n{truncated\n',
    });

    expect(() => ledgerItemsOf(root)).toThrow(/eval\/approvals\.jsonl.*line 2/u);
  });

  it("P2-8: renameInCassettes refuses corrupt JSON, writes RFC 8785 key order, and checks tool_calls[].name only", () => {
    const root = freshRoot("cassette-fixes");
    writeFiles(root, {
      "bad.cassette.json": "{not json",
    });
    expect(() => renameInCassettes(new VirtualWorkspace(root), "old-tool", "new-tool")).toThrow(
      /bad\.cassette\.json/u,
    );

    const clean = freshRoot("cassette-rfc8785");
    writeFiles(clean, {
      "content-only.cassette.json": JSON.stringify({
        version: 2,
        interactions: [
          {
            key: "agent:a",
            kind: "chat",
            component: "old-agent",
            request: "r",
            reply: { "2": 2, "10": 10, a: 1, content: '{"name":"old-tool"}' },
          },
        ],
      }),
      "real-call.cassette.json": JSON.stringify({
        version: 2,
        interactions: [
          {
            key: "agent:b",
            kind: "chat",
            component: "other-agent",
            request: "r",
            reply: { tool_calls: [{ name: "old-tool" }] },
          },
        ],
      }),
    });
    const ws = new VirtualWorkspace(clean);
    // old-tool only appears inside reply.content JSON text in content-only.cassette.json (NOT tool_calls[].name)
    const out = renameInCassettes(ws, "old-tool", "new-tool");
    expect(out.stale).toEqual(["real-call.cassette.json"]);

    const ws2 = new VirtualWorkspace(clean);
    renameInCassettes(ws2, "old-agent", "new-agent");
    const written = ws2.read("content-only.cassette.json") ?? "";
    // RFC 8785 UTF-16 code-unit order: "10" comes before "2" before "a" (not JS integer order)
    expect(written.indexOf('"10": 10')).toBeLessThan(written.indexOf('"2": 2'));
    expect(written.indexOf('"2": 2')).toBeLessThan(written.indexOf('"a": 1'));
  });

  it("P2-7: applyWorkspace refuses a symlink file before writing anything", () => {
    const root = freshRoot("tx-symlink");
    writeFiles(root, { "ok.ts": "old\n", "real.ts": "real\n" });
    symlinkSync(join(root, "real.ts"), join(root, "link.ts"));

    const ws = new VirtualWorkspace(root);
    ws.write("ok.ts", "new\n");
    ws.write("link.ts", "replaced\n");

    expect(() => {
      applyWorkspace(ws);
    }).toThrow(/link\.ts/u);
    expect(readFileSync(join(root, "ok.ts"), "utf8")).toBe("old\n");
    expect(lstatSync(join(root, "link.ts")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(root, "real.ts"), "utf8")).toBe("real\n");
  });

  it("P1-1: remove --workflow leaves another workflow's shared class and test file untouched", async () => {
    const desk = await makeDesk("remove-shared");
    // A second tool sharing the exact same basename, name and class name in another folder
    writeFiles(desk, {
      "src/other/refund.tool.ts": [
        'import { Tool } from "@agboss/core";',
        'import { NoInputDto } from "@agboss/core/dto";',
        '@Tool({ name: "refund-tool", description: "other", effect: "read-only", input: NoInputDto, output: NoInputDto })',
        "export class RefundTool { async execute() { return {}; } }",
        "",
      ].join("\n"),
      "src/other/other.agent.ts": [
        'import { Agent } from "@agboss/core";',
        'import { RefundTool } from "./refund.tool.js";',
        '@Agent({ name: "other-agent", description: "other", prompt: "other", model: "m", maxTokens: 100, tools: [RefundTool] })',
        "export class OtherAgent {}",
        "",
      ].join("\n"),
      "tests/other/refund.tool.test.ts":
        'import { RefundTool } from "../../src/other/refund.tool.js";\nexport const otherRef = RefundTool;\n',
    });

    const res = await agboss(
      ["remove", "refund-tool", "--workflow", "desk-workflow", "--yes", "--json"],
      desk,
    );
    expect(res.code, res.stdout).toBe(0);
    const envelope = JSON.parse(res.stdout) as {
      result: { deleted: string[]; modified: string[] };
    };
    const touched = [...envelope.result.deleted, ...envelope.result.modified];
    expect(envelope.result.deleted).toContain("src/tools/refund.tool.ts");
    expect(envelope.result.deleted).toContain("tests/tools/refund.tool.test.ts");
    expect(touched).not.toContain("tests/other/refund.tool.test.ts");
    expect(touched).not.toContain("src/other/other.agent.ts");
    expect(touched).not.toContain("src/other/refund.tool.ts");
    expect(existsSync(join(desk, "tests/other/refund.tool.test.ts"))).toBe(true);
    expect(readFileSync(join(desk, "src/other/other.agent.ts"), "utf8")).toContain("RefundTool");
  }, 180_000);

  it("P2-3: rename --workflow leaves another workflow's test file untouched and lists ambiguous cassettes/intents as checkByHand", async () => {
    const desk = await makeDesk("rename-shared");
    writeFiles(desk, {
      "src/other/billing.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "billing-agent", description: "other", prompt: "other", model: "m", maxTokens: 100 })',
        "export class BillingAgent {}",
        "",
      ].join("\n"),
      "tests/other/billing.agent.test.ts":
        'import { BillingAgent } from "../../src/other/billing.agent.js";\nexport const otherRef = BillingAgent;\n',
      "tests/shared.cassette.json": JSON.stringify({
        version: 2,
        interactions: [
          {
            key: "agent:billing-agent",
            kind: "chat",
            request: "r",
            component: "billing-agent",
            reply: { content: "x" },
          },
        ],
      }),
      "eval-suites/intent-changes/other-workflow/other-rule.intent.yaml": INTENT(
        "other-workflow",
        "other-rule",
        "billing-agent",
      ),
    });

    const res = await agboss(
      [
        "rename",
        "billing-agent",
        "invoice-agent",
        "--workflow",
        "desk-workflow",
        "--dry-run",
        "--json",
      ],
      desk,
    );
    expect(res.code, res.stdout).toBe(0);
    const envelope = JSON.parse(res.stdout) as {
      result: {
        created: string[];
        deleted: string[];
        modified: string[];
        checkByHand?: string[];
      };
      warnings: string[];
    };
    const allChanged = [
      ...envelope.result.created,
      ...envelope.result.deleted,
      ...envelope.result.modified,
    ];
    expect(allChanged).not.toContain("tests/other/billing.agent.test.ts");
    expect(allChanged).not.toContain("tests/other/invoice.agent.test.ts");
    expect(allChanged).not.toContain("tests/shared.cassette.json");
    expect(allChanged).not.toContain(
      "eval-suites/intent-changes/other-workflow/other-rule.intent.yaml",
    );
    expect(envelope.result.checkByHand).toEqual(
      expect.arrayContaining([
        "tests/shared.cassette.json",
        "eval-suites/intent-changes/other-workflow/other-rule.intent.yaml",
      ]),
    );
    expect(envelope.warnings.join("\n")).toMatch(/check by hand/iu);
  }, 180_000);

  it("P2-4: remove staleForRemoval matches exact names/symbols before unwire (no refund-tool-v2 false positive)", async () => {
    const desk = await makeDesk("remove-stale-exact");
    writeFiles(desk, {
      "eval-suites/other.eval-suite.ts":
        'export const suite = { name: "other-suite", cases: [{ name: "v2", note: "refund-tool-v2" }] };\n',
      "eval-suites/direct.eval-suite.ts": [
        'import { Agent } from "@agboss/core";',
        'import { RefundTool } from "../src/tools/refund.tool.js";',
        'export const suite = { name: "direct-suite", cases: [{ name: "refund" }] };',
        '@Agent({ name: "helper-agent", description: "h", prompt: "h", model: "m", maxTokens: 100, tools: [RefundTool] })',
        "export class HelperAgent {}",
        "",
      ].join("\n"),
      "eval/approvals.jsonl":
        '{"item":"suite-policy:other-suite"}\n{"item":"suite-policy:direct-suite"}\n',
    });

    const res = await agboss(["remove", "refund-tool", "--dry-run", "--json"], desk);
    expect(res.code, res.stderr).toBe(0);
    const envelope = JSON.parse(res.stdout) as { result: { staleApprovals: string[] } };
    expect(envelope.result.staleApprovals).toEqual(["suite-policy:direct-suite"]);
  }, 180_000);

  it("P2-6: rename refuses an in-repo symlink inside eval-suites/intent-changes before writing anything", async () => {
    const desk = await makeDesk("rename-symlink");
    // In-repo target passes VirtualWorkspace.inside; only safeWalk catches the symlink itself
    writeFiles(desk, {
      "eval-suites/other/evil.intent.yaml": INTENT("desk-workflow", "evil", "billing-agent"),
    });
    mkdirSync(join(desk, "eval-suites/intent-changes"), { recursive: true });
    symlinkSync(
      join(desk, "eval-suites/other"),
      join(desk, "eval-suites/intent-changes/desk-workflow-link"),
    );

    const res = await agboss(["rename", "billing-agent", "invoice-agent", "--yes", "--json"], desk);
    expect(res.code).toBe(2);
    const envelope = JSON.parse(res.stdout) as { error?: { code: string; message: string } };
    expect(envelope.error?.code).toBe("refactor.path-outside");
    expect(envelope.error?.message).toContain("desk-workflow-link");
    expect(existsSync(join(desk, "src/agents/billing/billing.agent.ts"))).toBe(true);
  }, 180_000);
});
