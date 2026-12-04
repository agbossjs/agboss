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

describe("which runs may reuse a cached verdict: only a person who asked, on a terminal", () => {
  const run = (over: {
    env?: Record<string, string>;
    stdinIsTTY?: boolean | undefined;
    trigger?: string;
  }) => judgeGateTriggerOf({ env: {}, stdinIsTTY: undefined, trigger: undefined, ...over });

  it("is local with --trigger local and a TTY", () => {
    expect(run({ trigger: "local", stdinIsTTY: true })).toBe(JudgeGateTrigger.Local);
  });

  it("fails closed: no opt-in, no terminal, or an unknown CI is never local", () => {
    expect(run({ stdinIsTTY: true })).toBe(JudgeGateTrigger.PullRequest);
    expect(run({ trigger: "local" })).toBe(JudgeGateTrigger.PullRequest);
    expect(run({ trigger: "local", stdinIsTTY: false })).toBe(JudgeGateTrigger.PullRequest);
    // an environment variable (it may come from the project's .env) is no opt-in
    expect(run({ env: { AGBOSS_LOCAL_CACHE: "1" }, stdinIsTTY: true })).toBe(
      JudgeGateTrigger.PullRequest,
    );
    // any CI variable forces non-local even with the option and a terminal
    for (const name of ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "JENKINS_URL"])
      expect(run({ env: { [name]: "true" }, trigger: "local", stdinIsTTY: true })).toBe(
        JudgeGateTrigger.PullRequest,
      );
    expect(run({ env: { SOME_NEW_CI: "1" } })).toBe(JudgeGateTrigger.PullRequest);
  });

  it("maps GitHub's schedule and release events, and none reads the cache", () => {
    expect(run({ env: { GITHUB_EVENT_NAME: "schedule" }, stdinIsTTY: true })).toBe(
      JudgeGateTrigger.Schedule,
    );
    expect(run({ env: { GITHUB_EVENT_NAME: "release" } })).toBe(JudgeGateTrigger.Release);
    for (const t of [run({}), run({ env: { GITHUB_EVENT_NAME: "release" } })])
      expect(effectiveTtlOf(t, 86_400_000)).toBe(0);
    expect(effectiveTtlOf(run({ trigger: "local", stdinIsTTY: true }), 86_400_000)).toBe(
      86_400_000,
    );
  });
});
