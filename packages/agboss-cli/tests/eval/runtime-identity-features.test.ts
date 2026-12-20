/**
 * #1703 AC2: a baseline's runtime records the version of every decision feature the project's sources define (read as data,
 * from git's view of the working tree), and nothing where it defines none or is no repository.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Decision, defineFeatures } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { runtimeIdentityOf } from "../../src/eval/runtime-identity.js";

const HEAD = 'import { defineFeatures, Decision } from "@agboss/core";\n';
const folder = (): string => realpathSync(mkdtempSync(join(tmpdir(), "agboss-runtime-features-")));
const git = (cwd: string): void => {
  execFileSync("git", ["init", "-q"], { cwd, stdio: "ignore" });
};

describe("#1703 AC2: the features in a runtime identity", () => {
  it("AC2: each feature's version by id, as defineFeatures computes it", () => {
    const root = folder();
    git(root);
    writeFileSync(
      join(root, "tone.features.ts"),
      `${HEAD}export const tone = defineFeatures({ features: { a: Decision.boolean("a?"), b: Decision.boolean("b?") } });\n`,
    );
    const real = defineFeatures({
      features: { a: Decision.boolean("a?"), b: Decision.boolean("b?") },
    });

    expect(runtimeIdentityOf(root).features).toEqual(real.hashes);
  });

  it("AC2: a repository whose sources define none has no features part", () => {
    const root = folder();
    git(root);
    writeFileSync(join(root, "x.ts"), "export const x = 1;\n");

    expect(runtimeIdentityOf(root)).not.toHaveProperty("features");
  });

  it("AC2: a folder that is no repository has none either", () => {
    const root = folder();
    writeFileSync(
      join(root, "tone.features.ts"),
      `${HEAD}export const tone = defineFeatures({ features: { a: Decision.boolean("a?") } });\n`,
    );

    expect(runtimeIdentityOf(root)).not.toHaveProperty("features");
  });
});
