/**
 * #305 AC4: `agboss generate` syncs the project skills before it writes its files (a dry run
 * writes nothing), and `result.skills` is in `--json`.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { cliSkillsSource } from "../../src/skills/source.js";
import { workflowDeclaration, writeApplication } from "../scaffold/application-fixture.js";
import { agboss, envelope } from "./agboss.js";

const BUNDLE_NAMES = cliSkillsSource()?.skills.map((skill) => skill.name) ?? [];

const DESK = { module: "src/desk/desk.workflow.ts", className: "Desk", name: "desk-workflow" };

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-generate-skills-"));
  writeApplication(root, DESK);
  mkdirSync(join(root, "src/desk"), { recursive: true });
  writeFileSync(join(root, DESK.module), workflowDeclaration(DESK));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ agboss: { application: "src/desk.application.ts" }, scripts: {} }),
  );
  return root;
}

// the sync reads os.homedir() for the shadow check: not the machine's own ~/.claude/skills/agboss
beforeAll(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), "agboss-home-"));
  process.env.USERPROFILE = process.env.HOME;
});

describe("#305 AC4: agboss generate syncs the project skills", () => {
  it("before writing: the skills line first, then the files written", async () => {
    const root = project();

    const call = await agboss(["generate", "workflow", "checkout-workflow"], root);

    expect(call.code, call.stderr).toBe(0);
    const lines = call.stdout.split("\n");
    const skills = lines.findIndex((line) =>
      line.startsWith("skills: .agents/skills/agboss installed"),
    );
    const written = lines.findIndex((line) =>
      line.includes("src/workflows/checkout/checkout.workflow.ts"),
    );
    expect(skills).toBeGreaterThanOrEqual(0);
    expect(written).toBeGreaterThan(skills);
    expect(existsSync(join(root, ".agents/skills/agboss/SKILL.md"))).toBe(true);
  });

  it("--json carries result.skills; --dry-run syncs nothing", async () => {
    const root = project();

    const dry = await agboss(["generate", "workflow", "checkout-workflow", "--dry-run"], root);
    const isSyncedByDryRun = existsSync(join(root, ".agents/skills/agboss"));
    const call = await agboss(["generate", "workflow", "checkout-workflow", "--json"], root);

    expect(dry.stdout).not.toContain("skills:");
    expect(isSyncedByDryRun).toBe(false);
    expect((envelope(call).result as { skills: unknown }).skills).toMatchObject({
      status: "synced",
      skills: BUNDLE_NAMES.map((name) => ({ name, status: "installed" })),
    });
  });
});
