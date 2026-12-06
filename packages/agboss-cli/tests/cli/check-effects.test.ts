import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const EFFECTS = fixture("cli/effects.application.ts");
const D146 = fixture("cli/effects-d146.application.ts");

interface Problem {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

describe("#1459: agboss check reports a service that says nothing of what it does", () => {
  it("names the service and what it does, through the helper; exit 3, the language layer", async () => {
    const call = await agboss(["check", "--json", "--application", EFFECTS], process.cwd());

    expect(call.code).toBe(3);
    const result = envelope(call).result as { checks: string[]; problems: Problem[] };
    expect(result.checks).toContain("effects");
    const effects = result.problems.filter((one) => one.code.startsWith("effect."));
    expect(effects.map((one) => one.code)).toEqual(["effect.service-undeclared"]);
    expect(effects[0]?.message).toContain("Notifier says nothing of what it does");
    expect(effects[0]?.message).toContain("its code uses fetch");
    expect(effects[0]?.file).toMatch(/effects\.application\.ts$/);
  });

  it("Decision 146 attacks: refuses a read-only step calling a writing MCP tool by computed name and a self-fenced facade writing outside runOnce", async () => {
    const call = await agboss(["check", "--json", "--application", D146], process.cwd());

    expect(call.code).toBe(3);
    const result = envelope(call).result as { checks: string[]; problems: Problem[] };
    expect(result.problems.map((one) => one.code).sort()).toEqual([
      "effect.read-only-reaches-write",
      "effect.unprotected-write",
    ]);
  });
});
