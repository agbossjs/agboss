/**
 * #1610 AC4: `agboss check` warns `[log.raw-console]` when a component writes to the global `console` —
 * itself or through a helper module — and stays silent for a shadowed `console`, a logger class and a
 * class marked `@AllowAmbientEffects`; the warning is exit 0 under `check`.
 */
import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const RAW = fixture("cli/raw-console.application.ts");

interface Warning {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

describe("AC4: agboss check warns on a raw console in a component", () => {
  it("AC4: warns on ambient console in component closures and respects exemptions", async () => {
    const call = await agboss(["check", "--json", "--application", RAW], process.cwd());

    expect(call.code, call.stdout + call.stderr).toBe(0);
    const warnings = (envelope(call).result as { warnings: Warning[] }).warnings.filter(
      (one) => one.code === "log.raw-console",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("Noisy writes to raw console (console)");
    expect(warnings[0]?.message).toContain("StepLogger");
    expect(warnings[0]?.file).toMatch(/raw-console-helper\.ts$/);
    expect(warnings[0]?.line).toBe(2);
  });

  it("AC4: the same problem is exit 0 and a printed warning without --json", async () => {
    const call = await agboss(["check", "--application", RAW], process.cwd());

    expect(call.code, call.stdout + call.stderr).toBe(0);
    expect(call.stdout + call.stderr).toContain(
      "raw-console-helper.ts:2 log.raw-console Noisy writes to raw console (console)",
    );
  });

  it("AC4: explain log.raw-console says why and what to inject", async () => {
    const call = await agboss(["explain", "log.raw-console"], process.cwd());

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("StepLogger");
    expect(call.stdout).toContain("@AllowAmbientEffects");
  });
});
