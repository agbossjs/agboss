/**
 * #863 (decision 142): `agboss eval status` says, per model judge, what the project's own files hold of it at $0 — its
 * fixtures (and the drafts waiting), the ledger's state, the Judge Gate's verdict in the cache, people's labels and whether
 * the baselines still stand for the judge — and recommends `agboss eval rescore-baseline` when only a judge changed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JudgeGateOutcome, JudgeGateProfile } from "@agboss/core/eval";
import { afterAll, describe, expect, it } from "vitest";
import {
  BoundMismatch,
  canonicalDigest,
  judgeGateCacheEntryOf,
  judgeGateCacheKey,
  loadApplicationClass,
  loadEvalSuites,
  surfaceOf,
  SurfaceKind,
  type ItemStatus,
  type Surface,
} from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import {
  EVAL_BASELINE_KIND,
  EVAL_BASELINE_SCHEMA_VERSION,
  type CompactEvalBaseline,
} from "../../src/eval/baseline-compact.js";
import { fixturesOf, judgesOf } from "../../src/eval/status-judges.js";
import { caseOf, sectionOf } from "../eval/baseline-fixtures.js";
import type { AffectedReason } from "../../src/eval/affected.js";
import { nextStepOf, type StatusSuite } from "../../src/eval/status-parts.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const APPLICATION = new URL("../fixtures/cli/score-traces/score.application.ts", import.meta.url)
  .pathname;
const JUDGE = "answer-grounded-judge";
const SUITE = "desk-model-eval-suite";

const contextAt = (cwd: string): CommandContext => ({
  command: "eval status",
  values: {},
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    cwd,
    stdinIsTTY: true,
  },
  say: () => undefined,
  warn: () => undefined,
});

/** The judges of the fixture application, read from a project folder of its own. */
async function judgesAt(
  root: string,
  analysis: { statuses?: ItemStatus[]; surfaces?: Map<string, Surface> } = {},
) {
  const loaded = await loadApplicationClass(APPLICATION, { typescript: false });
  const found = await loadEvalSuites(loaded, { typescript: false });
  return judgesOf(contextAt(root), loaded, found, {
    root,
    statuses: analysis.statuses ?? [],
    surfaces: analysis.surfaces ?? new Map(),
  });
}

const dirOf = (): string => {
  const root = mkdtempSync(join(tmpdir(), "agboss-status-judges-"));
  roots.push(root);
  return root;
};

const fixture = (id: string, kind: string): string =>
  JSON.stringify({
    id,
    kind,
    finish: "desk-workflow-finish",
    output: { text: "ok" },
    task: 'start desk-workflow-start: {"text":"hi"}',
  });

describe("a judge's fixtures files", () => {
  const filesAt = (): { suiteFile: string; folder: string } => {
    const root = dirOf();
    const folder = join(root, "judges");
    mkdirSync(folder);
    return { suiteFile: join(root, "x.eval-suite.ts"), folder };
  };

  it("are counted by kind, with the drafts waiting beside them, blank lines left out", () => {
    const { suiteFile, folder } = filesAt();
    writeFileSync(
      join(folder, "j.fixtures.jsonl"),
      [fixture("p1", "mustPass"), fixture("p2", "mustPass"), fixture("f1", "mustFail")].join("\n"),
    );
    writeFileSync(
      join(folder, "j.fixture-drafts.jsonl"),
      `${fixture("d1", "adversarial")}\n\n${fixture("d2", "mustFail")}\n`,
    );

    expect(fixturesOf(suiteFile, "j")).toStrictEqual({
      mustPass: 2,
      mustFail: 1,
      adversarial: 0,
      drafts: 2,
      isUnreadable: false,
    });
  });

  it("are zero where there are none, and a file that does not read is said, never thrown", () => {
    const { suiteFile, folder } = filesAt();

    expect(fixturesOf(suiteFile, "j")).toMatchObject({
      mustPass: 0,
      drafts: 0,
      isUnreadable: false,
    });
    writeFileSync(join(folder, "j.fixtures.jsonl"), "not json\n");
    expect(fixturesOf(suiteFile, "j")).toMatchObject({ mustPass: 0, isUnreadable: true });
  });
});

describe("agboss eval status: judges", () => {
  it("lists each model judge with nothing yet: no fixtures, no verdict, no labels, no baseline", async () => {
    const [found, ...rest] = await judgesAt(dirOf());

    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      judge: JUDGE,
      suites: [SUITE],
      ledger: "unknown",
      fixtures: { mustPass: 0, mustFail: 0, adversarial: 0, drafts: 0, isUnreadable: false },
      gate: { status: "missing" },
      labels: 0,
      baseline: "missing",
    });
  });

  it("counts people's labels of the judge's suites, blank lines left out", async () => {
    const root = dirOf();
    mkdirSync(join(root, "eval", "labels"), { recursive: true });
    writeFileSync(
      join(root, "eval", "labels", `${SUITE}.jsonl`),
      '{"runId":"a"}\n\n{"runId":"b"}\n',
    );

    expect((await judgesAt(root))[0]?.labels).toBe(2);
  });

  it("a baseline measured against another surface of the judge is changed; one that waits is pending-rescore; the same is fresh", async () => {
    const root = dirOf();
    const now = surfaceOf(SurfaceKind.Judge, `judge:${JUDGE}`, { prompt: "v2" });
    const before = surfaceOf(SurfaceKind.Judge, `judge:${JUDGE}`, { prompt: "v1" });
    const save = (surfaces: Record<string, string>, over: { pendingRescore?: true } = {}): void => {
      mkdirSync(join(root, "eval-suites", "baselines"), { recursive: true });
      const baseline: CompactEvalBaseline = {
        kind: EVAL_BASELINE_KIND,
        schemaVersion: EVAL_BASELINE_SCHEMA_VERSION,
        suite: SUITE,
        application: "score-traces-application",
        sections: { full: sectionOf([caseOf("a")], { surfaces, ...over }) },
      };
      writeFileSync(
        join(root, "eval-suites", "baselines", `${SUITE}.baseline.json`),
        JSON.stringify(baseline),
      );
    };
    const surfaces = new Map([[`judge:${JUDGE}`, now]]);
    const stateOf = async (): Promise<string | undefined> =>
      (await judgesAt(root, { surfaces }))[0]?.baseline;

    save({ [`judge:${JUDGE}`]: before.hash });
    expect(await stateOf()).toBe("changed");
    save({ [`judge:${JUDGE}`]: now.hash });
    expect(await stateOf()).toBe("fresh");
    save({ [`judge:${JUDGE}`]: now.hash }, { pendingRescore: true });
    expect(await stateOf()).toBe("pending-rescore");
    save({});
    expect(await stateOf()).toBe("changed");
  });
});

describe("the Judge Gate's verdict in the cache", () => {
  const report = {
    outcome: JudgeGateOutcome.Reliable,
    profile: JudgeGateProfile.Bootstrap,
    fixtures: { mustPass: 3, mustFail: 3, adversarial: 3 },
    tpr: { right: 9, n: 9, rate: 1, lower95: 0.7 },
    tnr: { right: 8, n: 9, rate: 0.89, lower95: 0.6 },
    adversarial: undefined,
    kappa: 0.8,
    problems: [],
    warnings: [],
    wrongFixtures: [],
  };
  const surface = surfaceOf(SurfaceKind.Judge, `judge:${JUDGE}`, { prompt: "v1" });
  const surfaces = new Map([[`judge:${JUDGE}`, surface]]);

  const cacheAt = (root: string, at: Date, profile = JudgeGateProfile.Bootstrap): void => {
    const digest = canonicalDigest([]);
    const dir = join(root, ".agboss", "eval-cache");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, judgeGateCacheKey(`judge:${JUDGE}`, surface.hash, digest, profile)),
      JSON.stringify(
        judgeGateCacheEntryOf(`judge:${JUDGE}`, surface.hash, digest, { ...report, profile }, at),
      ),
    );
  };

  it("is cached with what it measured while fresh, and expired after the policy's ttl", async () => {
    const root = dirOf();
    const at = new Date();
    cacheAt(root, at);

    expect((await judgesAt(root, { surfaces }))[0]?.gate).toStrictEqual({
      status: "cached",
      recordedAt: at.toISOString(),
      profile: JudgeGateProfile.Bootstrap,
      kappa: 0.8,
      tpr: 1,
      tnr: 0.89,
    });
    const stale = dirOf();
    cacheAt(stale, new Date(Date.now() - 3 * 24 * 3600 * 1000));
    expect((await judgesAt(stale, { surfaces }))[0]?.gate).toMatchObject({ status: "expired" });
  });

  it("prefers the strict profile's verdict, and is missing for another surface or a file that is no entry", async () => {
    const root = dirOf();
    cacheAt(root, new Date());
    cacheAt(root, new Date(), JudgeGateProfile.Strict);
    expect((await judgesAt(root, { surfaces }))[0]?.gate).toMatchObject({
      status: "cached",
      profile: JudgeGateProfile.Strict,
    });
    const other = new Map([
      [`judge:${JUDGE}`, surfaceOf(SurfaceKind.Judge, `judge:${JUDGE}`, { prompt: "v9" })],
    ]);
    expect((await judgesAt(root, { surfaces: other }))[0]?.gate).toStrictEqual({
      status: "missing",
    });
    const junk = dirOf();
    mkdirSync(join(junk, ".agboss", "eval-cache"), { recursive: true });
    writeFileSync(
      join(
        junk,
        ".agboss",
        "eval-cache",
        judgeGateCacheKey(
          `judge:${JUDGE}`,
          surface.hash,
          canonicalDigest([]),
          JudgeGateProfile.Bootstrap,
        ),
      ),
      "not json",
    );
    expect((await judgesAt(junk, { surfaces }))[0]?.gate).toStrictEqual({ status: "missing" });
  });
});

const suite = (reasons: StatusSuite["reasons"]): StatusSuite => ({
  suite: "desk-eval-suite",
  kind: "workflow",
  cases: 1,
  baseline: { file: "b.json", freshness: "stale" },
  reasons,
  drafts: 0,
});
const state = { checkProblems: 0, waiting: 0, isCacheTracked: false };
const changed = (itemId: string): AffectedReason => ({
  code: "surface-changed",
  itemId,
  change: BoundMismatch.Changed,
});
const pending: AffectedReason = { code: "pending-rescore" };

describe("the next step when a judge changed", () => {
  it("is a rescore when the only reasons a baseline is stale are judges (or a rescore that waits)", () => {
    for (const reasons of [[changed("judge:j")], [pending], [pending, changed("judge:j")]])
      expect(nextStepOf({ ...state, suites: [suite(reasons)] })).toMatchObject({
        stage: "baseline",
        command: "agboss eval rescore-baseline --suite desk-eval-suite --save-baseline",
      });
  });

  it("stays a run when anything else changed with it, or nothing says why", () => {
    const mixed = [changed("judge:j"), changed("case:c")];

    expect(nextStepOf({ ...state, suites: [suite(mixed)] }).command).toBe(
      "agboss eval run --affected --save-baseline",
    );
    expect(nextStepOf({ ...state, suites: [suite([])] }).command).toBe(
      "agboss eval run --affected --save-baseline",
    );
  });
});
