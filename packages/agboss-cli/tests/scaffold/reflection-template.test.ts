/** #1664 AC3: `agboss generate workflow <name> --template reflection` — what it writes; that it compiles, lints and passes is e2e.test.ts's. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import { agboss, envelope } from "../cli/agboss.js";
import { workflowDeclaration, writeApplication } from "./application-fixture.js";

const DESK = { module: "src/desk/desk.workflow.ts", className: "Desk", name: "desk-workflow" };
const folders: string[] = [];

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-reflect-template-"));
  folders.push(root);
  writeApplication(root, DESK);
  mkdirSync(join(root, "src/desk"), { recursive: true });
  writeFileSync(join(root, DESK.module), workflowDeclaration(DESK));
  return root;
}

describe("#1664: generate workflow --template reflection", () => {
  it("writes a start, an action that reads the hotspots, a finish and a test: no agent, no router", async () => {
    const { create, modify } = await planGenerate(
      "workflow",
      "ops-reflect-workflow",
      { template: "reflection" },
      project(),
    );

    expect(create.map((file) => file.path).sort()).toEqual([
      "src/actions/ops-reflect-digest.action.ts",
      "src/workflows/ops-reflect/ops-reflect.schedule.ts",
      "src/workflows/ops-reflect/ops-reflect.workflow.ts",
      "src/workflows/ops-reflect/text.workflow-finish.ts",
      "src/workflows/ops-reflect/text.workflow-start.ts",
      "tests/workflows/ops-reflect/ops-reflect.workflow.test.ts",
    ]);
    const textOf = (end: string) => create.find((file) => file.path.endsWith(end))?.content;
    // the tenant is the run's own: no text a caller gives names another one
    expect(textOf("digest.action.ts")).toContain("tenantId: this.tenant.tenantId");
    expect(textOf("ops-reflect.schedule.ts")).toContain("@Schedule(");
    expect(textOf("ops-reflect.schedule.ts")).toContain('name: "ops-reflect-schedule"');
    expect(textOf("ops-reflect.workflow.ts")).toContain(
      'import { OpsReflectDigestAction } from "../../actions/ops-reflect-digest.action.js";',
    );
    expect(modify[0]?.content).toContain("workflows: [Desk, OpsReflectWorkflow],");
    expect(modify[0]?.content).toContain("schedules: [OpsReflectSchedule]");
  });

  it("belongs to a workflow alone", async () => {
    await expect(
      planGenerate("agent", "billing-agent", { template: "reflection" }, project()),
    ).rejects.toBeInstanceOf(ScaffoldUsageError);
  });

  it("another template is a usage error that names the one there is", async () => {
    const call = await agboss(
      ["generate", "workflow", "ops-workflow", "--template", "other", "--dry-run", "--json"],
      project(),
    );

    expect(call.code).toBe(2);
    expect(JSON.stringify(envelope(call).error)).toContain("reflection");
  });
});
