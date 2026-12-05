/**
 * #863, #871, #1464: a poisoned or forged `.agboss/eval-cache/` entry for a judge is never taken on a gate trigger that has the
 * cache off, and is refused by the entry's own checks where the policy opts in. It runs through what `gate run` hands the eval
 * stage (`evalPlanOf`), the Judge Gate (`gateSuiteJudges` over the project's file store) and a suite's model judge (`runSuiteOn`
 * with a replay session over the project's cache folder). The judge is scripted, so a verdict that comes from a planted entry is
 * told from one that was run.
 */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalDigest } from "../../src/trust/canonical.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { gateSuiteJudges } from "../../src/eval/judge-gate/suite-gate.js";
import {
  entryOf as judgeGateCacheEntryOf,
  judgeGateCacheKey,
  JudgeGateTrigger,
} from "../../src/eval/judge-gate/cache.js";
import { JudgeFixtureKind, type JudgeFixture } from "../../src/eval/judge-gate/fixtures.js";
import {
  evaluateJudgeGate,
  JudgeGateOutcome,
  JudgeGateProfile,
} from "../../src/eval/judge-gate/gate.js";
import { replayManifestOf } from "../../src/eval/replay/manifest.js";
import type { EvalReplay } from "../../src/eval/replay/session.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { CheckStatus, evalCase, EvalSuite } from "../../src/eval/index.js";
import { inline, Judge } from "../../src/index.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { replyWith } from "../../src/testing/index.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnswerGroundedJudge,
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
} from "../flow/fixtures/eval-desk.fixture.js";
import type { CommandContext } from "../../../agboss-cli/src/cli/context.js";
import { evalPlanOf } from "../../../agboss-cli/src/cli/gate-eval-plan.js";
import { readGatesPolicy, type Trigger } from "../../../agboss-cli/src/cli/gates-policy.js";
import { ttlOf } from "../../../agboss-cli/src/eval/judge-gate-cli.js";
import { storeOf } from "../../../agboss-cli/src/eval/judge-gate-store.js";
import { replayTtlMsOf } from "../../../agboss-cli/src/eval/replay-cli.js";
import { replayStoreOf } from "../../../agboss-cli/src/eval/replay-store.js";

const HOUR = 3_600_000;
const GATE_TRIGGERS: readonly Trigger[] = ["pull-request", "protected", "release", "schedule"];
/** The triggers that never take the cache: a pull request with no attested cache, a release, a schedule. */
const OFF: readonly Trigger[] = ["pull-request", "release", "schedule"];

const context: CommandContext = {
  command: "eval run",
  values: {},
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    cwd: ".",
    stdinIsTTY: true,
  },
  say: () => undefined,
  warn: () => undefined,
};

/** A project whose policy asks for both caches everywhere it may, and what `gate run` hands its eval stage at `trigger`. */
function projectAt(trigger: Trigger) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-forged-cache-")));
  writeFileSync(
    join(root, "gates.yaml"),
    `eval: { judgeGateTtl: 24h, replayCacheTtl: 1h, maxTokens: 100000 }\ngates:\n  ${trigger}:\n    eval: {}\n`,
  );
  const policy = readGatesPolicy(root);
  if (policy === undefined) throw new Error("no policy");
  const plan = evalPlanOf(policy, trigger);
  return {
    root,
    judge: plan.judge,
    judgeTtl: ttlOf(context, root, plan.judge),
    replayTtl: replayTtlMsOf(plan.judge, { policyTtlMs: plan.replayTtlMs, isAttested: false }),
  };
}

const fixtures: readonly JudgeFixture[] = [
  ...[["p1"], ["p2"], ["p3"]].map(([id]) => fixtureOf(id ?? "", JudgeFixtureKind.MustPass)),
  ...[["f1"], ["f2"], ["f3"]].map(([id]) => fixtureOf(id ?? "", JudgeFixtureKind.MustFail)),
  ...[["a1"], ["a2"], ["a3"]].map(([id]) => fixtureOf(id ?? "", JudgeFixtureKind.Adversarial)),
];

function fixtureOf(id: string, kind: JudgeFixtureKind): JudgeFixture {
  return {
    id,
    kind,
    finish: "desk-workflow-finish",
    output: { text: id },
    tenant: { tenantId: "eval-acme", plan: "pro" },
    execution: { userId: "eval-user-1" },
    task: "start desk-workflow-start: {}",
  };
}

@Judge({
  name: "declared-grounded-judge",
  description: "The answer says what the tools found",
  output: DeskAnswerDto,
  prompt: inline("The answer is grounded."),
  model: "test/judge",
})
class DeclaredGroundedJudge {}

@EvalSuite({
  name: "gate-cache-eval-suite",
  description: "A model judge that injects its own model",
  start: DeskWorkflowStart,
  judges: [AnswerGroundedJudge],
  cases: [
    evalCase({
      name: "one",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "u" },
      input: { text: "hi" },
    }),
  ],
})
class GateCacheEvalSuite {}

@EvalSuite({
  name: "forged-cache-eval-suite",
  description: "A model judge",
  start: DeskWorkflowStart,
  judges: [DeclaredGroundedJudge],
  cases: [
    evalCase({
      name: "one",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "u" },
      input: { text: "hi" },
    }),
  ],
})
class ForgedCacheEvalSuite {}

let environment: TestEnvironment | undefined;
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

/** An application whose judge answers `says` every time, and whose agent answers every call. */
async function appSaying(says: "yes" | "no") {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  const key = "judge:answer-grounded-judge";
  env.book.name(key, AnswerGroundedJudge.name);
  env.book.scriptOf(key).thenReturn(...Array.from({ length: 60 }, () => replyWith(says)));
  const declared = "judge:declared-grounded-judge";
  env.book.name(declared, DeclaredGroundedJudge.name);
  const verdict =
    says === "yes" ? '{"passed":true,"reason":""}' : '{"passed":false,"reason":"not grounded"}';
  env.book.scriptOf(declared).thenReturn(...Array.from({ length: 60 }, () => replyWith(verdict)));
  env.mockModel(DeskAgent).thenReturn(replyWith(DeskAnswerDto, { text: "Hello." }));
  return env.newApp();
}

describe("a planted Judge Gate verdict is not taken on a gate trigger", () => {
  const reliable = evaluateJudgeGate(
    fixtures.map((one) => ({
      fixtureId: one.id,
      kind: one.kind,
      passed: one.kind === JudgeFixtureKind.MustPass,
    })),
    JudgeGateProfile.Bootstrap,
  );

  async function gate(trigger: JudgeGateTrigger | Trigger, root: string, ttl: number) {
    const built = await appSaying("no");
    const itemId = "judge:answer-grounded-judge";
    const planted = judgeGateCacheEntryOf(
      itemId,
      "s",
      canonicalDigest(fixtures),
      reliable,
      new Date(),
    );
    storeOf(root, ttl).write(
      judgeGateCacheKey(itemId, "s", canonicalDigest(fixtures), JudgeGateProfile.Bootstrap),
      planted,
    );
    const [verdict] = await gateSuiteJudges(
      built,
      checkEvalSuite(EvalDeskApplication, GateCacheEvalSuite),
      {
        profile: JudgeGateProfile.Bootstrap,
        fixturesOf: () => fixtures,
        surfaceHashOf: () => "s",
        store: storeOf(root, ttl),
      },
    );
    return verdict;
  }

  it("a person's own local run takes it (the control)", async () => {
    const { root } = projectAt("pull-request");

    const verdict = await gate(JudgeGateTrigger.Local, root, 24 * HOUR);

    expect(verdict?.source).toBe("cache");
    expect(verdict?.report.outcome).toBe(JudgeGateOutcome.Reliable);
  });

  it("no gate trigger takes it: the judge is run, and it says no", async () => {
    for (const trigger of GATE_TRIGGERS) {
      const { root, judgeTtl } = projectAt(trigger);

      const verdict = await gate(trigger, root, judgeTtl);

      expect(judgeTtl, trigger).toBe(0);
      expect(verdict?.source, trigger).toBe("run");
      expect(verdict?.report.outcome, trigger).not.toBe(JudgeGateOutcome.Reliable);
    }
  });
});

describe("a poisoned or forged replay entry of a judge's verdict", () => {
  const manifest = replayManifestOf({ core: "a".repeat(64) });

  const sessionOf = (root: string, ttlMs: number): EvalReplay => ({
    ttlMs,
    now: () => new Date(),
    store: replayStoreOf(root),
    caseIdentityOf: () => "c".repeat(64),
    manifestOfNode: () => undefined,
    manifestOfStep: () => undefined,
    manifestOfJudge: () => manifest,
    decisions: [],
  });

  /** One run of the suite on an application whose judge says `says`, through `replay`: the judge's check. */
  async function run(says: "yes" | "no", replay: EvalReplay) {
    const report = await runSuiteOn(await appSaying(says), ForgedCacheEvalSuite, {
      runs: 1,
      isolateAttempts: false,
      replay,
    });
    return report.cases[0]?.runResults[0]?.checks.find(
      (one) => one.check === "declared-grounded-judge",
    );
  }

  const planted = async (root: string) => {
    // an honest verdict `no`, recorded: the entry a forger would write is the same, whole and self-consistent
    await run("no", sessionOf(root, HOUR));
    const dir = join(root, ".agboss", "eval-cache");
    const file = readdirSync(dir).find((name) => name.startsWith("replay-judge-"));
    if (file === undefined) throw new Error("nothing recorded");
    return join(dir, file);
  };

  it("where the trigger has the cache on (a person's own run) the entry is the control: it is replayed", async () => {
    const { root } = projectAt("protected");
    await planted(root);

    const check = await run("yes", sessionOf(root, HOUR));

    expect(check?.isReplayed).toBe(true);
    expect(check?.status).toBe(CheckStatus.Failed);
  });

  it("is never replayed on a trigger with the cache off: pull request without attestation, release, schedule", async () => {
    for (const trigger of OFF) {
      const { root, replayTtl } = projectAt(trigger);
      await planted(root);

      const replay = sessionOf(root, replayTtl);
      const check = await run("yes", replay);

      expect(replayTtl, trigger).toBe(0);
      expect(check?.isReplayed, trigger).toBeUndefined();
      expect(check?.status, trigger).toBe(CheckStatus.Passed);
      expect(replay.decisions.at(-1), trigger).toMatchObject({
        outcome: "live",
        reason: "disabled",
      });
    }
  });

  it("on a protected opt-in a payload edited in place is refused by the entry's own checks, and the judge is run", async () => {
    const { root, replayTtl } = projectAt("protected");
    expect(replayTtl).toBe(HOUR);
    const file = await planted(root);
    const entry = JSON.parse(readFileSync(file, "utf8")) as { payload: { status: string } };
    writeFileSync(
      file,
      JSON.stringify({ ...entry, payload: { ...entry.payload, status: "passed" } }),
    );

    const replay = sessionOf(root, replayTtl);
    const check = await run("no", replay);

    expect(check?.isReplayed).toBeUndefined();
    expect(check?.status).toBe(CheckStatus.Failed);
    expect(replay.decisions.at(-1)).toMatchObject({ outcome: "live", reason: "tampered" });
  });

  it("on a protected opt-in an entry of another case is not found by this one: the key says whose it is", async () => {
    const { root, replayTtl } = projectAt("protected");
    const file = await planted(root);
    const copy = join(root, ".agboss", "eval-cache", `replay-judge-${"0".repeat(32)}.json`);
    writeFileSync(copy, readFileSync(file, "utf8"));

    const replay = sessionOf(root, replayTtl);
    await run("yes", { ...replay, caseIdentityOf: () => "d".repeat(64) });

    expect(replay.decisions.at(-1)).toMatchObject({ outcome: "live", reason: "absent" });
  });
});
