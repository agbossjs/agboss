import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const EFFECTS = fixture("cli/effects.application.ts");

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
});
