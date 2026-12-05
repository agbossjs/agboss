/**
 * #262 PR 3 (S55, S62): `testUnit` — a judge on its own: its injected `JudgeChatModel` is its own
 * model answering by script (`decideWith` on a decision model, `replyWith` on a chat model).
 * PR 4 (S115): its `reply` is a plain object of the judge's `reply` DTO, typed by the judge.
 */
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import { Injectable, JudgeVerdict } from "../../../src/index.js";
import {
  decideWith,
  failWith,
  ModelFailure,
  replyWith,
  testUnit,
} from "../../../src/testing/index.js";
import { PlainTextDto } from "../../../src/dto/index.js";
import { usd } from "../../../src/units/index.js";
import {
  AnswerGroundedJudge,
  JobReportDto,
  JobSearch,
} from "../../judges/fixtures/typed-judges.workflow.js";
import { GroundedJudge, ToneJudge } from "../fixtures/units.js";

const input = {
  variant: PlainTextDto,
  task: "Find TS jobs",
  output: { text: "Acme hires TS engineers [acme.example]" },
  attempt: 0,
};

/** No job is posted any more. */
@Injectable()
class NoJobsSearch extends JobSearch {
  override exists(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

describe("testUnit", () => {
  it("a decision judge passes on its scripted decision; the call's cost is its spend", async () => {
    const runJudge = testUnit(GroundedJudge, {
      model: decideWith({ grounded: 0.9 }, { cost: usd(0.003) }),
    });

    const { output, spend } = await runJudge(input);

    expect(output).toEqual(JudgeVerdict.passed());
    expect(spend.byCaller).toEqual({ "judge:grounded-judge": 0.003 });
  });

  it("and fails with its reason when the decision says no", async () => {
    const runJudge = testUnit(GroundedJudge, { model: decideWith({ grounded: 0.1 }) });

    const { output } = await runJudge(input);

    expect(output).toEqual(JudgeVerdict.failed("cite the source of every claim"));
  });

  it("a chat judge reads its model's reply", async () => {
    const runJudge = testUnit(ToneJudge, { model: [replyWith("PASS"), replyWith("FAIL")] });

    const first = await runJudge(input);
    const second = await runJudge(input);

    expect([first.output.passed, second.output.passed]).toEqual([true, false]);
  });

  it("a failed model call rejects the judge", async () => {
    const runJudge = testUnit(ToneJudge, { model: failWith(ModelFailure.Timeout) });

    await expect(runJudge(input)).rejects.toThrow();
  });

  it("the wrong call for its model's kind is ConfigError.ModelKind, as at run time", async () => {
    // GroundedJudge decides; scripted as a chat reply it never gets one
    const runJudge = testUnit(GroundedJudge, { model: replyWith("PASS") });

    await expect(runJudge(input)).rejects.toThrow("decides on typesafe/jev-1.13");
    expect(ConfigError.ModelKind.name).toBe("ConfigError.ModelKind");
  });

  it("a judge with no script has no live model to call", async () => {
    const runJudge = testUnit(GroundedJudge);

    await expect(runJudge(input)).rejects.toThrow("has no script");
  });

  it("a DTO judge takes its reply as a plain object of its DTO, typed by the judge", async () => {
    const runJudge = testUnit(AnswerGroundedJudge, {
      services: [NoJobsSearch],
    });
    const reply = { jobs: [{ title: "TS engineer", url: "https://jobs.example/1" }] };

    const { output } = await runJudge({
      variant: JobReportDto,
      output: reply,
      task: "Find TS jobs",
      attempt: 1,
    });

    expect(output).toEqual(JudgeVerdict.failed("the first job does not exist"));
  });

  it("a reply of another shape does not compile", async () => {
    const runReport = testUnit(AnswerGroundedJudge);
    const runText = testUnit(ToneJudge, { model: replyWith("PASS") });

    const task = { variant: JobReportDto, task: "t", attempt: 0 } as const;
    // @ts-expect-error -- AnswerGroundedJudge judges a JobReportDto, not text
    const wrong = runReport({ output: { text: "jobs" }, ...task });
    // @ts-expect-error -- ToneJudge judges a PlainTextDto: its reply is { text }, never a string
    const text = runText({ variant: PlainTextDto, output: "PASS", task: "t", attempt: 0 });

    await expect(wrong).rejects.toThrow(TypeError);
    await expect(text).resolves.toMatchObject({ output: { passed: true } });
  });
});
