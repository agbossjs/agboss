# Quality gates (judges)

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

`@Agent({ judges: [AnswerGroundedJudge], executionLimits: { maxRetries: 1 } })` runs every judge on the agent's reply. A
judge is a `@Judge({ output, deps })` class with a `judge(input)` method (sync or async); the
container creates it with its `deps`. One that injects `JudgeChatModel` (`deps: [JudgeChatModel]`) calls its
**own** model through the model gateway, so its spend is in the run's cost report (`judge:<name>`,
category `review`); one that does not is decided by code, at `$0`. A judge sees the agent's
answer **as its DTO** (#262 S115): `output` names what it judges, in every shape an agent's `output`
has — a DTO class, `oneOf(A, B)` (the output is `A | B`), `listOf(XDto)` (a `readonly XDto[]`) or
`PlainTextDto` for a text agent (`{ text }`) — and `judge({ variant, output, task, attempt })` gets
the validated answer object, never a serialized string, and `variant`, the class it validated as
(#262 S125): the class of the answer tool the agent used, never guessed from the answer's shape. For
a `oneOf(A, B)` judge `JudgeInput<A | B>` is a discriminated union on `variant`, and
`input.output instanceof A` narrows `output` to `A`; a single DTO, `listOf(XDto)` or `PlainTextDto` judge
has `variant` as that one class; a `listOf(A, B)` judge reads
`output: readonly (A | B)[]` — each item an instance of its class (`item instanceof A`). An agent whose `output` its judge does not judge
fails assembly with `[judge.wrong-output]`: a text agent with a DTO judge, a DTO agent with another
class, a `oneOf` variant the judge does not cover, a list agent with a judge of one value or the
other way round. A verdict is built with `JudgeVerdict.passed({ metrics? })` or
`JudgeVerdict.failed(reason, { metrics? })` — the only way; a failed verdict's `reason` goes back to
the agent for its retry, and once `maxRetries` retries are spent the run throws `StepError.QualityGate`
(`code: "step.agent.quality-gate"`, `rejections: [{ judge, reason }]`). A judge without a model
fails at app start (`[judge.no-model]`).

A judge that only asks its model needs no code: an empty class with a `prompt` (a `.prompt.md` file next
to it, or `inline(…)`) and an optional `threshold` in `(0, 1]` is a **declarative judge**. Its model answers
one structured verdict — `{ passed, reason }`, or with a `threshold` `{ score, reason }` that passes at
`score >= threshold` — and an answer that is no verdict fails the agent closed. The budgets are checked before
each of its model calls, and in tests it passes unless scripted.

A judge's model comes through the constructor (`deps: [JudgeChatModel]`): a chat model
(`judgeModel.invoke(...)`) or a **decision model** (`judgeModel.decide({ state, questions })`) —
every model of OpenRouter's Decisions API:
`typesafe/jev-1.13`, `openai/gpt-6-luna-decisions`, `perplexity/pplx-decider-v1(.1)-27b`,
`cloudflare/clef(-flash|-omni)`, `upstage/solar-decide`, `inception/mercury-decide`
(`DECISION_MODELS`; a provider with a `DecisionsDriver` serves them).
Questions come from `Decision.boolean` (yes/no → `probability` = P(yes)), `Decision.choice` (→ `choice`,
`probabilities`, `confidence`) and `Decision.score` (levels lowest first → `level` = the level's index, `score` = the provider's fractional level);
the answers are typed by them. `state` is a text, a JSON object, or text and media parts: `Decision.image(dataUrl)`,
`Decision.audio(dataUrl)` (sent as `input_audio`, raw base64 and the media type's format),
`Decision.video(dataUrl)` (`video_url`) and `Decision.file(dataUrl, filename)` (`file`) — base64 data
URLs only, never an address. **The provider decides the limits.** The language limits no question count,
no image, audio or video count, size, duration or media type, and splits nothing into several calls: the
request goes as asked. What the provider refuses (a 400, 413 or 422: too many questions, a clip too
long, a format it does not take) is `DecisionError.InvalidRequest` (`model.decision.invalid-request`) with the
provider's status (`details.status`) and its own words; what it echoes of your state and the key are
left out of the message. Only the structure is checked before the call: at least one question, at
least 2 options or levels, a valid data URL. An answer that does not fit its question fails with
`model.decision.invalid-response`.

Under a `@PiiPolicy` PII reads text, never bytes: an audio, a video, a file and an image of a kind other
than png, jpeg or webp cannot be masked, so a decision's state holding one is refused before the call
(`DecisionError.InvalidRequest`), fail closed. They reach a decision model only through
`PiiFileAction.AllowOriginal` on the file view: the pieces of the agent's files that a view with
`FileView.Original` (every applying policy saying `AllowOriginal`) already let through; media your code
puts in the state is refused, and so is a media-typed part of any shape other than the framework's own wire
shape (an address, a `file_id`, an extra key). Each media part sent unmasked to a decision model under a
policy is recorded, at the send, on the judge's verdict (`judgeVerdicts[].media`) or the model guardrail's
decision (`guardrailDecisions[].media`) in the step's record: media type, provider, model and caller; never
bytes or file names. One record per provider and model the request is sent to (a fallback hop is its own),
a failure after the send keeps it (a judge's or guardrail's call that fails carries a record marked
`isCallFailure`, with the media: not a verdict, and a guardrail's has no probability), and the retries inside one provider are one send: one record covers them. A redacted copy is not
counted as unmasked, nor are the png, jpeg and webp images PII exempts. A file's name is masked like any
text the model reads. Known limits: a model router keeps no such record; a tool's `DecisionModel.decide`
refuses media only while the agent's reading is active. Without a policy nothing changes. `decide` on a chat model or `invoke` on a decision model throws
`ConfigError.ModelKind` (`config.model-kind`).

<!-- snippet-context
import { InjectionToken } from "@agboss/core";
import { List, Text } from "@agboss/core/dto";
export class JobDto {
  @Text({ prompt: "the job's title" })
  title!: string;

  @Text({ prompt: "where the job is posted" })
  url!: string;
}
export class JobReportDto {
  @List(JobDto, { prompt: "the jobs found" })
  jobs!: JobDto[];
}
interface JobSearch {
  exists(url: string): Promise<boolean>;
  lastResults(): readonly string[];
}
const JOB_SEARCH = new InjectionToken<JobSearch>("JOB_SEARCH");
-->

```ts
import {
  Decision,
  Judge,
  JudgeDecisionModel,
  JudgeVerdict,
  type JudgeHandler,
  type JudgeInput,
} from "@agboss/core";

@Judge({
  maxModelCalls: 4,
  name: "answer-grounded-judge",
  model: "openai/gpt-6-luna-decisions",
  output: JobReportDto, // what it judges: the agent's output, as its DTO
  deps: [JudgeDecisionModel, JOB_SEARCH],
})
export class AnswerGroundedJudge implements JudgeHandler<JobReportDto> {
  constructor(
    private readonly judgeModel: JudgeDecisionModel,
    private readonly jobSearch: JobSearch,
  ) {}

  async judge({ output, task }: JudgeInput<JobReportDto>): Promise<JudgeVerdict> {
    const [first] = output.jobs;
    if (first === undefined || !(await this.jobSearch.exists(first.url))) {
      return JudgeVerdict.failed("the first job does not exist");
    }
    const a = await this.judgeModel.decide({
      state: { task, jobs: output.jobs.map((job) => job.title), results: this.jobSearch.lastResults() },
      questions: {
        grounded: Decision.boolean("Every job of the report appears in the results"),
        tone: Decision.choice("Tone of the report", {
          neutral: "Plain, factual",
          pushy: "Sells or pressures",
        }),
        quality: Decision.score("Overall usefulness", ["useless", "partial", "complete"]),
      },
    });
    // a.grounded.probability: number; a.tone.choice: "neutral" | "pushy"; a.quality.level: number (0, 1 or 2)
    return a.grounded.probability > 0.7 && a.tone.choice === "neutral"
      ? JudgeVerdict.passed({ metrics: { quality: a.quality.level } })
      : JudgeVerdict.failed("Only report jobs from the search results, neutrally.");
  }
}
```

In tests, script a chat judge like an agent — `mockModel(Judge).thenReturn(replyWith("PASS"))` — and a
decision judge with its answers by question id (an option, P(yes), a level's index or text):
`mockModel(AnswerGroundedJudge).thenReturn(decideWith({ grounded: 0.9, tone: "neutral", quality: 2 }, { cost: usd(0.0002) }))`;
on its own, `testUnit(AnswerGroundedJudge, …)({ variant, output, task, attempt })` takes `output` as a
plain object of its DTO, typed by the judge — another shape, or a `variant` with another class's
value, does not compile.

<!-- snippet-context
import { Integer, Text } from "@agboss/core/dto";
export class OfferDto {
  @Integer({ prompt: "the salary offered" })
  salary!: number;
}
export class RefusalDto {
  @Text({ prompt: "why the candidate is refused" })
  why!: string;
}
-->

```ts
import { Judge, JudgeChatModel, JudgeVerdict, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { oneOf } from "@agboss/core";

@Judge({ name: "fair-decision-judge", model: "typesafe/jev-1.13", output: oneOf(OfferDto, RefusalDto), deps: [JudgeChatModel], maxModelCalls: 4 })
export class FairDecisionJudge implements JudgeHandler<OfferDto | RefusalDto> {
  judge(input: JudgeInput<OfferDto | RefusalDto>): Promise<JudgeVerdict> {
    if (input.output instanceof OfferDto) {
      // input.variant is OfferDto, the class of the answer tool; input.output is an OfferDto
      return Promise.resolve(
        input.output.salary > 0
          ? JudgeVerdict.passed()
          : JudgeVerdict.failed("an offer pays something"),
      );
    }
    // input.output is a RefusalDto
    return Promise.resolve(
      input.output.why.trim() === ""
        ? JudgeVerdict.failed("a refusal says why")
        : JudgeVerdict.passed(),
    );
  }
}
```

Routers and guardrails work on any decision model too (`@Router({ model: "openai/gpt-6-luna-decisions" })`):
one choice question over the routes, options sorted so declaration order never changes the request.
