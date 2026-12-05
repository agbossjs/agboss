/** #1467 — a project that names no base branch asks git nothing: the base is never guessed. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";

const asked = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("../../src/eval/policy-git.js", () => ({
  runTrustedGit: (...args: unknown[]): string => {
    asked.calls.push(args);
    throw new Error("no git here");
  },
}));

const { hasBaselineOf } = await import("../../src/eval/baseline-presence.js");

describe("hasBaselineOf without a base ref", () => {
  it("answers from the disk alone and runs no git command", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-presence-git-"));
    const context = { values: {}, io: { cwd } } as unknown as CommandContext;

    expect(hasBaselineOf(context, undefined)).toBe(false);
    expect(asked.calls).toEqual([]);
    expect(hasBaselineOf(context, "base")).toBe(false);
    expect(asked.calls).toHaveLength(1);
  });
});
