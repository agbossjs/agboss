/**
 * #871 security review: the gate runs only on fixtures the ledger's surface covers, and only a person's
 * own local run may read the verdict cache.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  JudgeGateTrigger,
  effectiveTtlOf,
  judgeFixturesPartOf,
  SurfaceKind,
  surfaceOf,
  type Surface,
} from "@agboss/core/internal";
import { unsignedFixtureJudges } from "../../src/eval/judge-gate-fixtures.js";
import {
  judgeGateTriggerOf,
  judgesWithConflictingFixtures,
} from "../../src/eval/judge-gate-trust.js";

const fixture = (id: string): string =>
  JSON.stringify({ id, kind: "mustPass", finish: "f", output: {}, task: "t" });

const judgeSurface = (name: string, fixtures: string | undefined): Surface =>
  surfaceOf(SurfaceKind.Judge, `judge:${name}`, {
    form: "declarative",
    fixtures: fixtures === undefined ? undefined : "x",
  });

describe("the fixtures a judge is gated on", () => {
  const suiteWith = (text: string | undefined): string => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-871-"));
    mkdirSync(join(dir, "judges"));
    if (text !== undefined) writeFileSync(join(dir, "judges", "j.fixtures.jsonl"), text);
    return join(dir, "s.eval-suite.ts");
  };
  const signedFor = (text: string): Map<string, Surface> =>
    new Map([
      [
        "judge:j",
        {
          ...judgeSurface("j", "x"),
          parts: { fixtures: judgeFixturesPartOf(text) },
        },
      ],
    ]);

  it("are the signed ones: the file's part equals the surface's", () => {
    const text = `${fixture("a")}\n`;
    expect(unsignedFixtureJudges(suiteWith(text), ["j"], signedFor(text))).toEqual([]);
  });

  it("are refused when another suite keeps other fixtures for the same judge", () => {
    const signed = signedFor(`${fixture("a")}\n`);
    const other = suiteWith(`${fixture("a")}\n${fixture("b")}\n`);

    expect(unsignedFixtureJudges(other, ["j"], signed)).toEqual(["j"]);
  });

  it("are refused when the file is gone, or appeared where the surface has none", () => {
    expect(
      unsignedFixtureJudges(suiteWith(undefined), ["j"], signedFor(`${fixture("a")}\n`)),
    ).toEqual(["j"]);
    expect(
      unsignedFixtureJudges(
        suiteWith(`${fixture("a")}\n`),
        ["j"],
        new Map([["judge:j", judgeSurface("j", undefined)]]),
      ),
    ).toEqual(["j"]);
  });
});

describe("a project where suites disagree on a judge's fixtures", () => {
  it("is named by the judge; agreeing suites and other items are no conflict", () => {
    const a = { ...judgeSurface("j", "x"), parts: { fixtures: "p1" } };
    const b = { ...judgeSurface("j", "x"), parts: { fixtures: "p2" } };
    const none = judgeSurface("j", undefined);

    expect(judgesWithConflictingFixtures([a, b])).toEqual(["j"]);
    expect(judgesWithConflictingFixtures([a, none])).toEqual(["j"]);
    expect(judgesWithConflictingFixtures([a, a])).toEqual([]);
    expect(judgesWithConflictingFixtures([])).toEqual([]);
  });
});

describe("which runs may reuse a cached verdict", () => {
  it("only a local run outside CI", () => {
    expect(judgeGateTriggerOf({})).toBe(JudgeGateTrigger.Local);
    expect(judgeGateTriggerOf({ CI: "false" })).toBe(JudgeGateTrigger.Local);
    expect(judgeGateTriggerOf({ CI: "0" })).toBe(JudgeGateTrigger.Local);
  });

  it("never in CI: pull-request by default, schedule and release by the event", () => {
    expect(judgeGateTriggerOf({ CI: "true" })).toBe(JudgeGateTrigger.PullRequest);
    expect(judgeGateTriggerOf({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" })).toBe(
      JudgeGateTrigger.PullRequest,
    );
    expect(judgeGateTriggerOf({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule" })).toBe(
      JudgeGateTrigger.Schedule,
    );
    expect(judgeGateTriggerOf({ GITLAB_CI: "true" })).toBe(JudgeGateTrigger.PullRequest);
    for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "release" }])
      expect(effectiveTtlOf(judgeGateTriggerOf(env), 86_400_000)).toBe(0);
  });
});
