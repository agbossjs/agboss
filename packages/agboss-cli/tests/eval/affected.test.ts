/**
 * #863: which suites a change can have touched. A suite is unaffected only when every proof holds; a project policy
 * change (a tsconfig the runtime reads, decision 80 of #1453), a lockfile or core bump, a dynamic import the
 * analyzer cannot follow, a missing or unreadable baseline: each runs the suite, with its reason.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoundMismatch, JudgeGateTrigger } from "@agboss/core/internal";
import { afterEach, describe, expect, it } from "vitest";
import {
  affectedReasonsOf,
  isAffectedIgnoredBy,
  reasonsLineOf,
  type BaselineStanding,
  type SuiteStanding,
} from "../../src/eval/affected.js";
import { policySurfaceOf } from "../../src/eval/project-policy.js";
import type { CompactBaselineSection } from "../../src/eval/baseline-compact.js";
import { sectionOf } from "./baseline-fixtures.js";

const RUNTIME = { coreVersion: "0.1.2", lockfileDigest: "lock-1", projectPolicy: "policy-1" };
const SURFACES = { "suite-policy:s": "p1", "case:s/a": "c1", "judge:j": "j1" };

const standing = (over: Partial<SuiteStanding> = {}): SuiteStanding => ({
  surfaces: SURFACES,
  incomplete: [],
  missing: [],
  runtime: RUNTIME,
  ...over,
});

const section = (over: Partial<CompactBaselineSection> = {}): CompactBaselineSection =>
  sectionOf([], { surfaces: SURFACES, runtime: RUNTIME, ...over });

const baseline = (over: Partial<CompactBaselineSection> = {}): BaselineStanding => ({
  kind: "found",
  section: section(over),
});

describe("affectedReasonsOf", () => {
  it("proves a suite unaffected when every surface, the runtime and the analysis match", () => {
    expect(affectedReasonsOf(standing(), baseline())).toEqual([]);
  });

  it("a changed, a removed and a new surface each name their item", () => {
    const reasons = affectedReasonsOf(
      standing({ surfaces: { "suite-policy:s": "p2", "judge:j": "j1", "case:s/new": "n" } }),
      baseline(),
    );
    expect(reasons).toEqual([
      { code: "surface-changed", itemId: "case:s/a", change: "removed" },
      { code: "surface-changed", itemId: "case:s/new", change: "unbound" },
      { code: "surface-changed", itemId: "suite-policy:s", change: "changed" },
    ]);
  });

  it.each([
    "projectPolicy",
    "lockfileDigest",
    "coreVersion",
    "applicationDigest",
    "targetDigest",
  ] as const)("a changed %s is a reason of its own", (part) => {
    const reasons = affectedReasonsOf(
      standing({ runtime: { ...RUNTIME, [part]: "other" } }),
      baseline(),
    );
    expect(reasons).toEqual([
      {
        code: "runtime-changed",
        part,
        recorded: RUNTIME[part as keyof typeof RUNTIME],
        current: "other",
      },
    ]);
  });

  it("a node suite's baseline from before the target's digest existed is affected: undefined is not the digest now (decision 145)", () => {
    const reasons = affectedReasonsOf(
      standing({ runtime: { ...RUNTIME, targetDigest: "t1" } }),
      baseline(),
    );

    expect(reasons).toEqual([
      { code: "runtime-changed", part: "targetDigest", recorded: undefined, current: "t1" },
    ]);
  });

  it("a target that cannot be pinned is affected whatever the baseline recorded, naming the parts in order", () => {
    const now = standing({ targetUnpinned: ["rag:Kb", "code:LookupAgent"] });

    for (const runtime of [RUNTIME, { ...RUNTIME, targetDigest: "t1" }])
      expect(affectedReasonsOf(now, baseline({ runtime }))).toContainEqual({
        code: "target-unpinned",
        parts: ["code:LookupAgent", "rag:Kb"],
      });
    expect(
      reasonsLineOf([{ code: "target-unpinned", parts: ["code:LookupAgent", "rag:Kb"] }]),
    ).toBe("the target of the suite cannot be pinned (code:LookupAgent, rag:Kb)");
    expect(affectedReasonsOf(standing({ targetUnpinned: [] }), baseline())).toEqual([]);
  });

  it("a baseline that records no runtime proves nothing about it", () => {
    const found = baseline({ runtime: undefined });
    expect(affectedReasonsOf(standing(), found)).toEqual([{ code: "runtime-unrecorded" }]);
  });

  it("fails safe: no baseline, an unreadable one, a section waiting for a rescore", () => {
    expect(affectedReasonsOf(standing(), { kind: "none", tier: "full" })).toEqual([
      { code: "no-baseline", tier: "full" },
    ]);
    expect(affectedReasonsOf(standing(), { kind: "unreadable", message: "not JSON" })).toEqual([
      { code: "baseline-unreadable", message: "not JSON" },
    ]);
    expect(affectedReasonsOf(standing(), baseline({ pendingRescore: true }))).toEqual([
      { code: "pending-rescore" },
    ]);
  });

  it("fails safe: a closure the analyzer cannot complete, a class it does not reach, a surface it cannot hash", () => {
    const reasons = affectedReasonsOf(
      standing({
        incomplete: ["Zed", "Alpha"],
        missing: ["Ghost"],
        unhashable: "judge: no digest",
      }),
      baseline(),
    );
    expect(reasons).toEqual([
      { code: "surface-unhashable", message: "judge: no digest" },
      { code: "closure-incomplete", classes: ["Alpha", "Zed"] },
      { code: "closure-missing", classes: ["Ghost"] },
    ]);
  });

  it("names its reasons for a person, with no value of a case", () => {
    const line = reasonsLineOf([
      { code: "surface-changed", itemId: "case:s/a", change: BoundMismatch.Changed },
      { code: "closure-incomplete", classes: ["Zed"] },
    ]);
    expect(line).toBe(
      "case:s/a changed; the analyzer cannot see all the code of Zed (a dynamic import)",
    );
  });
});

describe("the trigger", () => {
  it.each([
    [JudgeGateTrigger.Protected, true],
    [JudgeGateTrigger.Release, true],
    [JudgeGateTrigger.Schedule, true],
    [JudgeGateTrigger.PullRequest, false],
    [JudgeGateTrigger.Local, false],
  ])("%s ignores --affected: %s", (trigger, ignored) => {
    expect(isAffectedIgnoredBy(trigger)).toBe(ignored);
  });
});

describe("decision 80: a tsconfig change moves the project policy a baseline records", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const policyOf = (compilerOptions: Record<string, unknown>): string => {
    const root = mkdtempSync(join(tmpdir(), "affected-policy-"));
    roots.push(root);
    writeFileSync(join(root, "package.json"), '{ "scripts": {} }');
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions }));
    return policySurfaceOf(root, {}).hash;
  };

  it("a runtime-affecting option invalidates every suite; the standing then differs in projectPolicy only", () => {
    const before = policyOf({ target: "ES2022", useDefineForClassFields: false });
    const after = policyOf({ target: "ES2022", useDefineForClassFields: true });

    expect(after).not.toBe(before);
    const recorded = baseline({ runtime: { ...RUNTIME, projectPolicy: before } });
    expect(
      affectedReasonsOf(standing({ runtime: { ...RUNTIME, projectPolicy: after } }), recorded),
    ).toEqual([
      { code: "runtime-changed", part: "projectPolicy", recorded: before, current: after },
    ]);
  });
});
