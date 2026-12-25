/** #1850 — a step that met a hold runs again after the lift: every error that is a hold is one that ends no step's run. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HELD_AT_STEP } from "../../src/app/remote/effects-under-way.js";

const SRC = join(import.meta.dirname, "../../src");
const HOLD_CLASS = /class (\w+) extends (?:HeldStepError|CheckpointUnsealError)\b/g;

describe("#1850: the errors a held step leaves in its checkpoint", () => {
  it("every class of a hold in the source is named", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" });
    const classes = files
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => [...readFileSync(join(SRC, file), "utf8").matchAll(HOLD_CLASS)])
      .map((found) => found[1]);
    expect(classes).toContain("EffectOutcomeUnknownError");
    expect([...HELD_AT_STEP].sort()).toEqual(
      ["CheckpointUnsealError", "HeldStepError", ...classes].sort(),
    );
  });
});
