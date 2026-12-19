/**
 * #1625 AC2 — `agboss rename <old> <new> (--dry-run | --yes)`: the class, the decorator name, the sibling files and
 * their imports, the wiring, the VCR cassettes and the unsigned draft intents move together; the project passes
 * `agboss check` right after; nothing signed is ever edited and the stale approvals are listed; a failure writes nothing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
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

/** The code of a file without its string literals and line comments: a title or a draft's comment may still say the old name. */
const withoutStrings = (text: string): string =>
  text.replace(/\/\/.*$/gmu, "").replace(/(["'`])(?:(?!\1)[^\n])*\1/gu, "");

const INTENT = (node: string): string =>
  `statement: Refunds over 100 need a manager\nscope:\n  cohorts: ["*"]\n  nodes:\n    - ${node}\n`;
const CASSETTE = (component: string, tool: string): string =>
  `${JSON.stringify(
    {
      version: 2,
      interactions: [
        {
          key: `agent:${component}`,
          kind: "chat",
          component,
          reply: { content: "x", tool_calls: [{ name: tool }] },
        },
      ],
    },
    null,
    2,
  )}\n`;

let desk: string;
beforeEach(async () => {
  desk = await makeDesk("rename");
  writeFiles(desk, {
    "tests/agents/billing/billing.cassette.json": CASSETTE("billing-agent", "refund-tool"),
    "eval-suites/intent-changes/desk-workflow/draft-one.intent.yaml": INTENT("billing-agent"),
    "eval-suites/intent-changes/desk-workflow/signed-one.intent.yaml": INTENT("billing-agent"),
    "eval/approvals.jsonl": '{"item":"intent-change:desk-workflow/signed-one"}\n',
  });
}, 60_000);

const rename = async (...argv: string[]) => {
  const run = await agboss(["rename", ...argv, "--json"], desk);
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

describe("AC2: agboss rename", () => {
  it("AC2: --dry-run lists what would change and touches nothing", async () => {
    const before = treeOf(desk);

    const { run, envelope } = await rename("billing-agent", "invoice-agent", "--dry-run");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.dryRun).toBe(true);
    expect(envelope.result.created).toEqual(
      expect.arrayContaining([expect.stringMatching(/invoice\.agent\.ts$/)]),
    );
    expect(envelope.result.deleted).toEqual(
      expect.arrayContaining([expect.stringMatching(/billing\.agent\.ts$/)]),
    );
    expect(treeOf(desk)).toEqual(before);
  }, 180_000);

  it("AC2: --yes renames the class, name, files, imports, cassette and draft intent, and agboss check passes", async () => {
    const approvals = readFileSync(join(desk, "eval/approvals.jsonl"), "utf8");
    const signed = readFileSync(
      join(desk, "eval-suites/intent-changes/desk-workflow/signed-one.intent.yaml"),
      "utf8",
    );

    const { run, envelope } = await rename("billing-agent", "invoice-agent", "--yes");

    expect(run.code, run.stderr).toBe(0);
    const tree = treeOf(desk);
    const names = Object.keys(tree);
    expect(names.some((file) => file.endsWith("billing.agent.ts"))).toBe(false);
    expect(names.some((file) => file.endsWith("invoice.agent.ts"))).toBe(true);
    expect(names.some((file) => file.endsWith("invoice.prompt.md"))).toBe(true);
    const everything = Object.entries(tree)
      .filter(([file]) => /^(src|tests)\/.*\.(ts|md)$/.test(file))
      .map(([, text]) => text)
      .join("\n");
    const offenders = Object.entries(tree)
      .filter(
        ([file, text]) =>
          /^(src|tests)\//.test(file) && withoutStrings(text).includes("BillingAgent"),
      )
      .map(
        ([file, text]) =>
          `${file}: ${text
            .split("\n")
            .filter((line) => line.includes("BillingAgent"))
            .join(" | ")}`,
      );
    expect(offenders).toEqual([]);
    expect(everything).toContain("InvoiceAgent");
    expect(everything).toContain('name: "invoice-agent"');
    expect(tree["tests/agents/billing/billing.cassette.json"]).toContain(
      '"component": "invoice-agent"',
    );
    expect(tree["tests/agents/billing/billing.cassette.json"]).toContain('"name": "refund-tool"');
    expect(tree["eval-suites/intent-changes/desk-workflow/draft-one.intent.yaml"]).toContain(
      "invoice-agent",
    );
    expect(tree["eval-suites/intent-changes/desk-workflow/signed-one.intent.yaml"]).toBe(signed);
    expect(tree["eval/approvals.jsonl"]).toBe(approvals);
    expect(envelope.result.staleApprovals).toEqual(["intent-change:desk-workflow/signed-one"]);
    expect(envelope.result.nextCommand).toBe("agboss eval review --list --json");
    expect(envelope.warnings.join("\n")).toContain("agboss eval review --list --json");
    expect((await agboss(["check", "--json"], desk)).code).toBe(0);
  }, 240_000);

  it("AC2: renaming a tool leaves the replies of a cassette alone and lists the cassette as stale", async () => {
    const { run, envelope } = await rename("refund-tool", "payback-tool", "--yes");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.staleCassettes).toEqual(["tests/agents/billing/billing.cassette.json"]);
    expect(
      readFileSync(join(desk, "tests/agents/billing/billing.cassette.json"), "utf8"),
    ).toContain('"name": "refund-tool"');
    expect(existsSync(join(desk, "src/tools/payback.tool.ts"))).toBe(true);
  }, 240_000);

  it("AC2: a name without the kind's suffix is exit 2, refactor.invalid-name, and nothing is written", async () => {
    const before = treeOf(desk);

    const { run, envelope } = await rename("billing-agent", "intake", "--yes");

    expect(run.code).toBe(2);
    expect(envelope.error.code).toBe("refactor.invalid-name");
    expect(treeOf(desk)).toEqual(before);
  }, 120_000);

  it("AC2: a name that is taken is exit 4, scaffold.conflict; an unknown target exit 2, refactor.not-found", async () => {
    const taken = await rename("billing-agent", "triage-agent", "--yes");
    const unknown = await rename("biling-agent", "invoice-agent", "--yes");

    expect(taken.run.code).toBe(4);
    expect(taken.envelope.error.code).toBe("scaffold.conflict");
    expect(unknown.run.code).toBe(2);
    expect(unknown.envelope.error).toMatchObject({
      code: "refactor.not-found",
      details: { closest: "billing-agent" },
    });
  }, 120_000);

  it("AC2: neither --dry-run nor --yes is exit 2, usage.confirmation-required", async () => {
    const { run, envelope } = await rename("billing-agent", "invoice-agent");

    expect(run.code).toBe(2);
    expect(envelope.error.code).toBe("usage.confirmation-required");
  }, 120_000);
});
