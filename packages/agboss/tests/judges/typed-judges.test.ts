/**
 * #262 PR 4 (S113, S115): a judge sees the agent's answer as its DTO — `@Judge({ reply })` +
 * `JudgeHandler<TReply>`; `reply` a DTO class, `oneOf(A, B)` or `PlainTextDto`; an agent whose
 * output its judge does not judge fails assembly with `[judge.wrong-output]`; a failed verdict's
 * `reason` goes back to the agent for its retry. PR 5 (S125): `input.variant` is the class the answer
 * validated as — from the answer tool the agent used — and `JudgeInput<A | B>` a discriminated union
 * on it; a `listOf(A, B)` judge reads each item as an instance of its class.
 */
import { StepError } from "../../src/core/error-families/step-errors.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../src/flow/analyse/analyse.js";
import { JudgeVerdict, type JudgeInput } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { replyWith, testUnit, testWith, type ModelRequest } from "../../src/testing/index.js";
import { offline } from "../components/fixture/deps-contract.workflow.js";
import { execute } from "../helpers/flow.js";
import { TaskStart } from "./fixtures/judged.workflow.js";
import {
  DecisionsJudge,
  DecisionsSummaryAgent,
  FairDecisionJudge,
  JobDto,
  JobReportDto,
  JobsScoutAgent,
  JobsSummaryAgent,
  ListJudgeApplication,
  ListJudgeWorkflow,
  PanelScreenerAgent,
  VariantListJudgeApplication,
  VariantListJudgeWorkflow,
  WrongValueReplyWorkflow,
  JobSearch,
  OfferDto,
  OfferWorkflowFinish,
  RefusalDto,
  RefusalWorkflowFinish,
  ReportWorkflowFinish,
  ScoutAgent,
  ScreenerAgent,
  TypedJudgeApplication,
  VariantJudgeApplication,
  VariantLog,
  JobsJudge,
  TextJudge,
  WrongListReplyWorkflow,
  WrongReplyApplication,
  WrongReplyWorkflow,
  WrongReportReplyWorkflow,
} from "./fixtures/typed-judges.workflow.js";
import type { Class } from "../../src/components/injection.js";

/** Every text the model was sent in one request. */
const textsOf = (request: ModelRequest | undefined): string[] =>
  request?.kind === "chat"
    ? request.messages.map((line) =>
        typeof line.text === "string" ? line.text : JSON.stringify(line.text),
      )
    : [];

const JOB: JobDto = { title: "TS engineer", url: "https://jobs.example/acme/1" };

const REPORT: JobReportDto = { jobs: [JOB] };

/** The classes `VariantLog.seen` was called with, in order — compared by identity below. */
const seenOf = (calls: readonly (readonly unknown[])[]): readonly unknown[] =>
  calls.map(([variant]) => variant);

/** S125: `instanceof` narrows a oneOf judge's output; reading it before does not compile. */
const salaryOf = (input: JudgeInput<OfferDto | RefusalDto>): number | undefined => {
  // @ts-expect-error -- not narrowed yet: the reply may be a RefusalDto
  const unnarrowed: number = input.output.salary;
  return input.output instanceof OfferDto ? input.output.salary : unnarrowed;
};

describe("a DTO judge", () => {
  const test = testWith(TypedJudgeApplication);

  test("reads the answer as its validated DTO, not as text", async ({
    app,
    mockModel,
    mockService,
  }) => {
    mockService(JobSearch).exists.mockResolvedValue(true);
    mockModel(ScoutAgent).thenReturn(replyWith(JobReportDto, REPORT));

    const result = await execute(app, TaskStart, { text: "find a TS job" });

    expect(result).toFinishWith(ReportWorkflowFinish, REPORT);
    expect(mockService(JobSearch).exists.mock.calls).toEqual([["https://jobs.example/acme/1"]]);
  });

  test("its variant is its one class, the class itself", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const log = mockService(VariantLog);
    mockService(JobSearch).exists.mockResolvedValue(true);
    mockModel(ScoutAgent).thenReturn(replyWith(JobReportDto, REPORT));

    await execute(app, TaskStart, { text: "find a TS job" });

    expect(seenOf(log.seen.mock.calls)).toEqual([JobReportDto]);
  });

  test("a failed verdict's reason reaches the agent's retry", async ({
    app,
    mockModel,
    mockService,
  }) => {
    mockService(JobSearch).exists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockModel(ScoutAgent)
      .thenReturn(replyWith(JobReportDto, { jobs: [{ title: "Gone", url: "https://gone" }] }))
      .thenReturn(replyWith(JobReportDto, REPORT));

    const result = await execute(app, TaskStart, { text: "find a TS job" });

    expect(result).toFinishWith(ReportWorkflowFinish, REPORT);
    const [first, second] = mockModel(ScoutAgent).requests;
    expect(textsOf(first).join("\n")).not.toContain("the first job does not exist");
    expect(textsOf(second).at(-1)).toContain(
      "[answer-grounded-judge] the first job does not exist",
    );
  });

  test("spent retries fail the run with every rejection's reason", async ({
    app,
    mockModel,
    mockService,
  }) => {
    mockService(JobSearch).exists.mockResolvedValue(false);
    mockModel(ScoutAgent).thenReturnAlways(replyWith(JobReportDto, REPORT));

    const run = execute(app, TaskStart, { text: "find a TS job" });

    await expect(run).rejects.toBeInstanceOf(StepError.QualityGate);
    await expect(run).rejects.toMatchObject({
      retries: 1,
      rejections: [{ judge: "answer-grounded-judge", reason: "the first job does not exist" }],
    });
  });
});

describe("a oneOf judge", () => {
  const test = testWith(VariantJudgeApplication);

  test("judges the variant the agent answered with", async ({ app, mockModel }) => {
    mockModel(ScreenerAgent)
      .thenReturn(replyWith(OfferDto, { salary: 0 }))
      .thenReturn(replyWith(RefusalDto, { why: "no TypeScript" }));

    const result = await execute(app, TaskStart, { text: "screen Ann" });

    expect(result).toFollowPath([TaskStart, ScreenerAgent, RefusalWorkflowFinish]);
    expect(result).toFinishWith(RefusalWorkflowFinish, { why: "no TypeScript" });
    const [, retry] = mockModel(ScreenerAgent).requests;
    expect(textsOf(retry).at(-1)).toContain("[fair-decision-judge] an offer pays something");
  });

  test("reads variant: the class of the answer tool the agent used", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const log = mockService(VariantLog);
    mockModel(ScreenerAgent)
      .thenReturn(replyWith(OfferDto, { salary: 0 }))
      .thenReturn(replyWith(RefusalDto, { why: "no TypeScript" }));

    await execute(app, TaskStart, { text: "screen Ann" });

    const variants = seenOf(log.seen.mock.calls);
    expect(variants).toHaveLength(2);
    expect(variants[0]).toBe(OfferDto);
    expect(variants[1]).toBe(RefusalDto);
  });

  test("a refusal that says nothing goes back to the agent", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const log = mockService(VariantLog);
    mockModel(ScreenerAgent)
      .thenReturn(replyWith(RefusalDto, { why: " " }))
      .thenReturn(replyWith(OfferDto, { salary: 5 }));

    const result = await execute(app, TaskStart, { text: "screen Ann" });

    expect(result).toFinishWith(OfferWorkflowFinish, { salary: 5 });
    expect(seenOf(log.seen.mock.calls)).toEqual([RefusalDto, OfferDto]);
    const [, retry] = mockModel(ScreenerAgent).requests;
    expect(textsOf(retry).at(-1)).toContain("[fair-decision-judge] a refusal says why");
  });

  it("on its own: each variant with its class, narrowed by instanceof", async () => {
    const runJudge = testUnit(FairDecisionJudge);

    const offer = await runJudge({
      variant: OfferDto,
      output: { salary: 10 },
      task: "screen Ann",
      attempt: 0,
    });
    const refusal = await runJudge({
      variant: RefusalDto,
      output: { why: " " },
      task: "screen Ann",
      attempt: 0,
    });

    expect(offer.output).toEqual(JudgeVerdict.passed({ metrics: { salary: 10 } }));
    expect(refusal.output).toEqual(JudgeVerdict.failed("a refusal says why"));
    const task = {
      task: "t",
      attempt: 0,
      toolCalls: [],
      retrievals: [],
      history: [],
      files: [],
    } as const;
    expect(salaryOf({ variant: OfferDto, output: { salary: 3 }, ...task })).toBe(3);
  });

  it("a variant with another class's value does not compile", async () => {
    const runJudge = testUnit(FairDecisionJudge);

    // @ts-expect-error -- variant OfferDto with a RefusalDto value
    const wrong = runJudge({ variant: OfferDto, output: { why: "x" }, task: "t", attempt: 0 });
    // @ts-expect-error -- a oneOf judge's input names its variant
    const missing = runJudge({ output: { salary: 1 }, task: "t", attempt: 0 });

    // given as is: a value that is no OfferDto stays plain, so the judge reads it as the refusal
    await expect(wrong).resolves.toMatchObject({ output: { passed: true } });
    await expect(missing).rejects.toThrow(TypeError);
  });
});

describe("a list judge", () => {
  const test = testWith(ListJudgeApplication);

  test("reads the list of DTOs; its reason reaches the retry", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const log = mockService(VariantLog);
    mockService(JobSearch).exists.mockImplementation((url: string) =>
      Promise.resolve(url !== "https://gone"),
    );
    mockModel(JobsScoutAgent)
      .thenReturn(replyWith(JobDto, [JOB, { title: "Gone", url: "https://gone" }]))
      .thenReturn(replyWith(JobDto, [JOB]));
    mockModel(JobsSummaryAgent).thenReturn(replyWith("One TS job."));

    const result = await execute(app, TaskStart, { text: "find TS jobs" });

    expect(result.output).toEqual({ text: "One TS job." });
    expect(mockService(JobSearch).exists.mock.calls).toEqual([
      [JOB.url],
      ["https://gone"],
      [JOB.url],
    ]);
    const [, retry] = mockModel(JobsScoutAgent).requests;
    expect(textsOf(retry).at(-1)).toContain("[jobs-judge] every job must still be posted");
    expect(seenOf(log.seen.mock.calls)).toEqual([JobDto, JobDto]);
  });

  it("on its own: variant is the list's one class; another class does not compile", async () => {
    const runJudge = testUnit(JobsJudge);

    const { output } = await runJudge({ variant: JobDto, output: [JOB], task: "t", attempt: 0 });
    // @ts-expect-error -- a list of JobDto has variant JobDto, not JobReportDto
    const wrong = runJudge({ variant: JobReportDto, output: [JOB], task: "t", attempt: 0 });

    expect(output).toEqual(JudgeVerdict.passed({ metrics: { jobs: 1 } }));
    await expect(wrong).resolves.toMatchObject({ output: { passed: true } });
  });
});

describe("a list-of-oneOf judge", () => {
  const test = testWith(VariantListJudgeApplication);

  test("reads each item's variant and value", async ({ app, mockModel, mockService }) => {
    const log = mockService(VariantLog);
    mockModel(PanelScreenerAgent)
      .thenReturn(replyWith(OfferDto, [{ salary: 1 }, { salary: 2 }]))
      .thenReturn(replyWith(RefusalDto, [{ why: "no TypeScript" }]));
    mockModel(DecisionsSummaryAgent).thenReturn(replyWith("One refusal."));

    const result = await execute(app, TaskStart, { text: "screen the panel" });

    expect(result.output).toEqual({ text: "One refusal." });
    const [, retry] = mockModel(PanelScreenerAgent).requests;
    expect(textsOf(retry).at(-1)).toContain("[decisions-judge] make at most one offer");
    const variants = seenOf(log.seen.mock.calls);
    expect(variants).toEqual([OfferDto, OfferDto, RefusalDto]);
    expect(variants[2]).toBe(RefusalDto);
  });

  it("on its own: testUnit takes each item as an instance of its class", async () => {
    const items: readonly (OfferDto | RefusalDto)[] = [
      Object.assign(new OfferDto(), { salary: 1 }),
      Object.assign(new RefusalDto(), { why: "no TypeScript" }),
    ];

    const { output } = await testUnit(DecisionsJudge)({
      output: items,
      task: "the panel",
      attempt: 0,
    });

    expect(output).toEqual(JudgeVerdict.passed({ metrics: { offers: 1 } }));
  });

  it("an item that is no decision does not compile", async () => {
    const runJudge = testUnit(DecisionsJudge);
    const task = { task: "t", attempt: 0 } as const;

    // @ts-expect-error -- an item is an OfferDto or a RefusalDto
    const stranger = runJudge({ output: [{ unrelated: 1 }], ...task });

    await expect(stranger).resolves.toMatchObject({ output: { passed: true } });
  });
});

describe("a text judge", () => {
  it("has variant PlainTextDto, the class of its { text } reply", async () => {
    const runJudge = testUnit(TextJudge);

    const { output } = await runJudge({
      variant: PlainTextDto,
      output: { text: "ok" },
      task: "t",
      attempt: 0,
    });

    expect(output).toEqual(JudgeVerdict.passed());
  });
});

describe("[judge.wrong-output]", () => {
  const wrongReplies = (workflow: Class): readonly string[] =>
    checkWorkflow(workflow)
      .errors.filter(({ code }) => code === "judge.wrong-output")
      .map(({ message }) => message);

  it("a oneOf output whose variant its judge does not judge, and a text agent with a DTO judge", () => {
    expect(wrongReplies(WrongReplyWorkflow)).toEqual([
      expect.stringMatching(
        /offer-judged-screener-agent answers oneOf\(OfferDto, RefusalDto\), but its judge OfferOnlyJudge judges OfferDto — it does not judge RefusalDto/u,
      ),
      expect.stringMatching(
        /report-judged-writer-agent answers text \(no output: PlainTextDto\), but its judge AnswerGroundedJudge judges JobReportDto — it does not judge PlainTextDto/u,
      ),
    ]);
  });

  it("a DTO output with a text judge", () => {
    expect(wrongReplies(WrongReportReplyWorkflow)).toEqual([
      expect.stringMatching(
        /text-judged-scout-agent answers JobReportDto, but its judge TextJudge judges PlainTextDto — it does not judge JobReportDto/u,
      ),
    ]);
  });

  it("a list output with a judge of one value", () => {
    expect(wrongReplies(WrongListReplyWorkflow)).toEqual([
      expect.stringMatching(
        /list-judged-scout-agent answers listOf\(JobDto\), but its judge AnswerGroundedJudge judges JobReportDto — the agent answers a list: set @Judge\(\{ output: listOf\(…\) \}\)/u,
      ),
    ]);
  });

  it("one value with a list judge", () => {
    expect(wrongReplies(WrongValueReplyWorkflow)).toEqual([
      expect.stringMatching(
        /list-judged-reporter-agent answers JobReportDto, but its judge JobsJudge judges listOf\(JobDto\) — the judge judges a list, but the agent answers one value/u,
      ),
    ]);
  });

  it("a list judge of the agent's list fits", () => {
    expect(wrongReplies(ListJudgeWorkflow)).toEqual([]);
    expect(wrongReplies(VariantListJudgeWorkflow)).toEqual([]);
  });

  it("fails the application's assembly before any model call", async () => {
    await expect(createTestAppWith(WrongReplyApplication, offline())).rejects.toThrow(
      /\[judge\.wrong-output\]/u,
    );
  });
});

describe("#1457 [judge.wrong-output] names the agent and every class its judge leaves out", () => {
  it("each workflow's violations, with their nodes", () => {
    const found = [
      WrongReplyWorkflow,
      WrongListReplyWorkflow,
      WrongReportReplyWorkflow,
      WrongValueReplyWorkflow,
    ].map((workflow) =>
      checkWorkflow(workflow)
        .errors.filter(({ code }) => code === "judge.wrong-output")
        .map(({ message, nodes }) => ({ message, nodes })),
    );

    expect(found).toMatchInlineSnapshot(`
      [
        [
          {
            "message": "wrong-reply-workflow: offer-judged-screener-agent answers oneOf(OfferDto, RefusalDto), but its judge OfferOnlyJudge judges OfferDto — it does not judge RefusalDto: set @Judge({ output }) to the agent's output (oneOf(…) for its variants, listOf(…) for a list, PlainTextDto for a text agent)",
            "nodes": [
              "offer-judged-screener-agent",
            ],
          },
          {
            "message": "wrong-reply-workflow: report-judged-writer-agent answers text (no output: PlainTextDto), but its judge AnswerGroundedJudge judges JobReportDto — it does not judge PlainTextDto: set @Judge({ output }) to the agent's output (oneOf(…) for its variants, listOf(…) for a list, PlainTextDto for a text agent)",
            "nodes": [
              "report-judged-writer-agent",
            ],
          },
        ],
        [
          {
            "message": "wrong-list-reply-workflow: list-judged-scout-agent answers listOf(JobDto), but its judge AnswerGroundedJudge judges JobReportDto — the agent answers a list: set @Judge({ output: listOf(…) })",
            "nodes": [
              "list-judged-scout-agent",
            ],
          },
        ],
        [
          {
            "message": "wrong-report-reply-workflow: text-judged-scout-agent answers JobReportDto, but its judge TextJudge judges PlainTextDto — it does not judge JobReportDto: set @Judge({ output }) to the agent's output (oneOf(…) for its variants, listOf(…) for a list, PlainTextDto for a text agent)",
            "nodes": [
              "text-judged-scout-agent",
            ],
          },
        ],
        [
          {
            "message": "wrong-value-reply-workflow: list-judged-reporter-agent answers JobReportDto, but its judge JobsJudge judges listOf(JobDto) — the judge judges a list, but the agent answers one value: set @Judge({ output }) to the agent's output",
            "nodes": [
              "list-judged-reporter-agent",
            ],
          },
        ],
      ]
    `);
  });
});
