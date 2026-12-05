/**
 * #863, #871, #1467: which runs are a person's own and which a CI's, by each variable a CI system sets and each event it
 * names; and what the gate says of fixtures nobody signed, a file that is no fixtures file, and the approvals it holds back.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JudgeGateTrigger, judgeFixturesPartOf, type Surface } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import {
  fixturesFileOf,
  requireSignedFixtures,
  unsignedFixtureJudges,
} from "../../src/eval/judge-gate-fixtures.js";
import { unapprovedFixturesError } from "../../src/eval/judge-gate-errors.js";
import {
  affectedTriggerOf,
  fixturesPartOf,
  isCiEnvironment,
  judgeGateTriggerOf,
  judgesWithConflictingFixtures,
} from "../../src/eval/judge-gate-trust.js";

const CI_VARIABLES = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TF_BUILD",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "DRONE",
  "TRAVIS",
];
const { Local, PullRequest, Protected, Release, Schedule } = JudgeGateTrigger;

describe("a CI system's variables", () => {
  it.each(CI_VARIABLES)("%s set to a value says the process is run by a CI", (name) => {
    expect(isCiEnvironment({ [name]: "true" })).toBe(true);
    expect(isCiEnvironment({ [name]: "1" })).toBe(true);
  });

  it.each(["", "0", "false", "FALSE", "False"])("a variable set to %j is not set", (value) => {
    for (const name of CI_VARIABLES) expect(isCiEnvironment({ [name]: value })).toBe(false);
    expect(isCiEnvironment({})).toBe(false);
  });
});

describe("the trigger of a run", () => {
  const person = { stdinIsTTY: true, trigger: "local" };

  it("is local for a person's own run on a terminal, and for no other", () => {
    expect(judgeGateTriggerOf({ env: {}, ...person })).toBe(Local);
    expect(judgeGateTriggerOf({ env: {}, stdinIsTTY: false, trigger: "local" })).toBe(PullRequest);
    expect(judgeGateTriggerOf({ env: {}, stdinIsTTY: undefined, trigger: "local" })).toBe(
      PullRequest,
    );
    expect(judgeGateTriggerOf({ env: {}, stdinIsTTY: true, trigger: undefined })).toBe(PullRequest);
    expect(judgeGateTriggerOf({ env: {}, stdinIsTTY: true, trigger: "ci" })).toBe(PullRequest);
  });

  it.each(CI_VARIABLES)("is never local with %s set", (name) => {
    expect(judgeGateTriggerOf({ env: { [name]: "true" }, ...person })).toBe(PullRequest);
    expect(judgeGateTriggerOf({ env: { [name]: "0" }, ...person })).toBe(Local);
  });

  it("maps GitHub's schedule and release events whatever else is said", () => {
    expect(judgeGateTriggerOf({ env: { GITHUB_EVENT_NAME: "schedule" }, ...person })).toBe(
      Schedule,
    );
    expect(judgeGateTriggerOf({ env: { GITHUB_EVENT_NAME: "release" }, ...person })).toBe(Release);
    expect(judgeGateTriggerOf({ env: { GITHUB_EVENT_NAME: "push" }, ...person })).toBe(Local);
  });
});

describe("the trigger --affected decides by", () => {
  it.each(CI_VARIABLES)("is a whole run in a CI with %s set that is not a pull request", (name) => {
    expect(affectedTriggerOf({ [name]: "true" }, PullRequest)).toBe(Protected);
    expect(affectedTriggerOf({ [name]: "true", GITHUB_EVENT_NAME: "push" }, Local)).toBe(Protected);
    expect(
      affectedTriggerOf({ [name]: "true", GITHUB_EVENT_NAME: "pull_request" }, PullRequest),
    ).toBe(PullRequest);
    expect(affectedTriggerOf({ [name]: "false" }, PullRequest)).toBe(PullRequest);
  });

  it("is a whole run on a protected ref or a merge queue, in a CI or not", () => {
    expect(affectedTriggerOf({ GITHUB_REF_PROTECTED: "true" }, Local)).toBe(Protected);
    expect(
      affectedTriggerOf({ GITHUB_REF_PROTECTED: "1", GITHUB_EVENT_NAME: "pull_request" }, Local),
    ).toBe(Protected);
    expect(affectedTriggerOf({ GITHUB_EVENT_NAME: "merge_group" }, Local)).toBe(Protected);
    expect(affectedTriggerOf({ GITHUB_REF_PROTECTED: "", GITHUB_EVENT_NAME: "push" }, Local)).toBe(
      Local,
    );
  });

  it("keeps the trigger of a release and a schedule in a CI, and takes a whole run for any other", () => {
    for (const [trigger, expected] of [
      [Release, Release],
      [Schedule, Schedule],
      [PullRequest, Protected],
      [Local, Protected],
    ] as const)
      expect(affectedTriggerOf({ CI: "true", GITHUB_EVENT_NAME: "push" }, trigger)).toBe(expected);
  });

  it("is the trigger as it is outside a CI, whatever the event", () => {
    expect(affectedTriggerOf({ GITHUB_EVENT_NAME: "push" }, Local)).toBe(Local);
    expect(affectedTriggerOf({}, PullRequest)).toBe(PullRequest);
  });
});

const surface = (itemId: string, fixtures?: string): Surface =>
  asFixture<Surface>({ itemId, hash: "h", parts: fixtures === undefined ? {} : { fixtures } });

describe("the judges' fixtures part", () => {
  it("is the part of the judge's surface, none for no surface or a surface with none", () => {
    expect(fixturesPartOf(surface("judge:j", "p"))).toBe("p");
    expect(fixturesPartOf(surface("judge:j"))).toBeUndefined();
    expect(fixturesPartOf(undefined)).toBeUndefined();
  });

  it("makes a conflict of the judge items only: another kind of item with two parts is none", () => {
    expect(
      judgesWithConflictingFixtures([
        surface("case:s/a", "1"),
        surface("case:s/a", "2"),
        surface("judge:j", "1"),
        surface("judge:j", "2"),
        surface("judge:k", "1"),
        surface("judge:k", "1"),
      ]),
    ).toEqual(["j"]);
  });
});

describe("the held-out fixtures of a judge", () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-judge-gate-"));
  mkdirSync(join(dir, "judges"));
  const suiteFile = join(dir, "a.eval-suite.ts");
  const good = `${JSON.stringify({ id: "a", kind: "mustPass", finish: "f", output: {}, task: "t" })}\n`;
  writeFileSync(join(dir, "judges", "good.fixtures.jsonl"), good);
  writeFileSync(join(dir, "judges", "bad.fixtures.jsonl"), `${good}{ nope\n`);

  it("are none, with no part, where the judge has no file", () => {
    expect(fixturesFileOf(suiteFile, "none")).toEqual({ fixtures: [], part: undefined });
  });

  it("are the fixtures of judges/<judge>.fixtures.jsonl beside the suite, with the part its text has", () => {
    const read = fixturesFileOf(suiteFile, "good");

    expect(read.fixtures.map((one) => one.id)).toEqual(["a"]);
    expect(read.part).toBe(judgeFixturesPartOf(good));
  });

  it("are refused when the file is no fixtures file: a language error naming the file and the line", () => {
    let error: unknown;
    try {
      fixturesFileOf(suiteFile, "bad");
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(CliError);
    expect(error).toMatchObject({
      kind: "language",
      code: "eval.judge-fixtures-invalid",
      message: `${join(dir, "judges", "bad.fixtures.jsonl")} is not a fixtures file: line 2: it is no JSON`,
    });
  });

  it("are signed when the surface's part is the file's, and blocked (exit 8) when it is not, naming the judges", () => {
    const signed = new Map([["judge:good", surface("judge:good", judgeFixturesPartOf(good))]]);
    expect(unsignedFixtureJudges(suiteFile, ["good"], signed)).toEqual([]);
    expect(() => {
      requireSignedFixtures(suiteFile, ["good"], signed);
    }).not.toThrow();

    const moved = new Map([
      ["judge:good", surface("judge:good", "other")],
      ["judge:none", surface("judge:none", "other")],
    ]);
    expect(unsignedFixtureJudges(suiteFile, ["good", "none"], moved)).toEqual(["good", "none"]);
    let error: unknown;
    try {
      requireSignedFixtures(suiteFile, ["good", "none"], moved);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({
      kind: "eval-blocked",
      code: "eval.judge-fixtures-unsigned",
      message:
        "judge good, none: the fixtures this suite reads are not the ones the judge's surface covers (another suite keeps other fixtures for it, or the file changed since it was signed) — nothing was gated",
    });
  });
});

describe("fixtures nobody approved", () => {
  it("are a gate error (exit 7) under the check's own code, saying each problem", () => {
    const error = unapprovedFixturesError([{ message: "one" }, { message: "two" }]);

    expect(error).toMatchObject({
      kind: "gate",
      code: "judge.unapproved-fixtures",
      message: "[judge.unapproved-fixtures] one; two",
    });
  });
});
