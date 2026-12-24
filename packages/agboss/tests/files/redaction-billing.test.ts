/**
 * #899 (review of #1809): every call the built-in redactor made is billed once, whatever became of its answer —
 * in the step's spend and in the ledger, under `files:redactor` — on the paths of an input's and a tool result's
 * files, across a pause and a recovery; and a block rule stops the file before the second look is paid for.
 */
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { Budget, BudgetScope, type BudgetHandler } from "../../src/budgets/budget.js";
import {
  GuardrailError,
  LimitError,
  PiiError,
} from "../../src/core/error-families/limit-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { Text } from "../../src/dto/index.js";
import type { FileDto } from "../../src/dto/standard/file.js";
import { FileRedactor } from "../../src/files/file-redactor.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import {
  GuardrailVerdict,
  InputGuardrail,
  PiiFileAction,
  PiiKind,
  PiiPolicy,
  Tool,
} from "../../src/index.js";
import {
  InMemoryCostLedgerRepository,
  type LedgerEntry,
} from "../../src/infrastructure/cost-ledger.repository.js";
import type { ExecutionHistoryRecord } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { refusedAnswerMessage } from "../../src/prompts/agents.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { usd, type Usd } from "../../src/units/index.js";
import { TestApplicationDailyBudget } from "../flow/fixtures/budgets.js";
import { OwnerToolApproval } from "../flow/fixtures/owner-approval.fixture.js";
import { answerOf, execute } from "../helpers/flow.js";
import { GroundedJudge } from "./guardrails.fixture.js";
import { FETCHABLE, FetchTool, inline, readerApplication } from "./reader.factory.js";

@PiiPolicy({
  name: "billing-hide-pii-policy",
  description: "Hides cards; refuses a social security number a model finds",
  rules: [PiiKind.CardNumber.mask(), PiiKind.UsSsn.block("No SSN please.")],
  files: PiiFileAction.RedactWithModel,
})
class BillingPolicy {}

/** Blocks whatever it is shown. */
@InputGuardrail({ name: "billing-guardrail", description: "Blocks all", refusal: "Blocked." })
class BlockAllGuardrail {
  check(): GuardrailVerdict {
    return GuardrailVerdict.blocked();
  }
}

/** A guardrail that cannot decide: the step fails. */
@InputGuardrail({ name: "broken-guardrail", description: "Cannot decide", refusal: "Blocked." })
class BrokenGuardrail {
  check(): GuardrailVerdict {
    throw new Error("the check is down");
  }
}

class NoteDto {
  @Text({ prompt: "the note" })
  note!: string;
}

/** A tool a person approves: the agent's loop pauses at it. */
@Tool({
  name: "note-tool",
  description: "Keeps a note",
  effect: "read-only",
  input: NoteDto,
  output: NoteDto,
  approval: OwnerToolApproval,
})
class NoteTool {
  execute(note: NoteDto): Promise<NoteDto> {
    return Promise.resolve(note);
  }
}

/** A redaction call costs a dollar: the second one crosses it. */
@Budget({ name: "billing-budget", scope: BudgetScope.Execution })
class OneAndAHalfBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1.5);
  }
}

const VERIFIED = ModelFiles.of({
  views: [FileView.Redacted],
  sources: [FileSource.Input, FileSource.ToolResults],
  allowedMediaTypes: ["image/png"],
  verifyRedaction: true,
});
const SINGLE = ModelFiles.of({
  views: [FileView.Redacted],
  allowedMediaTypes: ["image/png"],
});

const verified = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
});
const single = readerApplication({
  keepsHistory: true,
  files: SINGLE,
  piiPolicies: [BillingPolicy],
});
const guarded = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
  guardrails: [BlockAllGuardrail],
});
const broken = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
  guardrails: [BrokenGuardrail],
});
const judgedApp = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
  judges: [GroundedJudge],
});
const pausing = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
  tools: [FetchTool, NoteTool],
});
const limited = readerApplication({
  keepsHistory: true,
  files: VERIFIED,
  piiPolicies: [BillingPolicy],
  budgets: [TestApplicationDailyBudget, OneAndAHalfBudget],
});

const COST = { cost: usd(1) };
const region = (target: string) =>
  `{"regions":[{"target":"${target}","x":0.1,"y":0.1,"w":0.2,"h":0.2}]}`;
const card = () => replyWith(region("card-number"), COST);
const ssn = () => replyWith(region("us-ssn"), COST);
const none = () => replyWith('{"regions":[]}', COST);
const junk = () => replyWith("no json", COST);

/** A picture of its own bytes: one colour per file. */
async function picture(red: number): Promise<FileDto> {
  const bytes = await sharp({
    create: { width: 200, height: 100, channels: 3, background: { r: red, g: 200, b: 200 } },
  })
    .png()
    .toBuffer();
  return inline(bytes, "image/png", `photo-${String(red)}.png`);
}

let saved: () => readonly LedgerEntry[] = () => [];

/** The redactor's calls in the ledger: each entry once, by its id. */
const ledgered = (): number =>
  new Set(
    saved()
      .filter((entry) => entry.caller === "files:redactor")
      .map((entry) => entry.ledgerId),
  ).size;

interface Spent {
  readonly spend: { readonly byCaller: Readonly<Record<string, number>> };
}

/** The dollars the redactor's calls are billed in an execution that ended. */
const billed = (result: Spent): number | undefined => result.spend.byCaller["files:redactor"];

let kept: () => ExecutionHistoryRecord | undefined = () => undefined;

/** The same of the step a failure ended: what its record in the history holds. */
const billedByStep = (): number | undefined => {
  const step = kept()?.steps.at(-1);
  return step === undefined ? undefined : billed(step);
};

const thrownBy = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

beforeEach(() => {
  const save = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  const keep = vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");
  kept = () => keep.mock.calls.at(-1)?.[0];
  saved = () => save.mock.calls.flatMap(([, entries]) => entries);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("an input's files: calls made = calls billed", () => {
  testWith(verified.Application)("a clean copy: 2 made, 2 billed", async ({ app, mockModel }) => {
    const redactor = mockModel(FileRedactor).thenReturn(card(), none());
    mockModel(verified.Agent).thenReturn(replyWith("ok"));

    const result = await execute(app, verified.Start, { document: await picture(1) });

    expect(redactor.requests).toHaveLength(2);
    expect(billed(result)).toBeCloseTo(2);
    expect(ledgered()).toBe(2);
  });

  testWith(verified.Application)(
    "the same picture twice, and another one: 4 made, 4 billed, every file shown",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(card(), none(), card(), none());
      const agent = mockModel(verified.Agent).thenReturn(replyWith("ok"));
      const same = await picture(1);

      const result = await execute(app, verified.Start, {
        document: same,
        pages: [same, await picture(2)],
      });

      expect(redactor.requests).toHaveLength(4);
      expect(billed(result)).toBeCloseTo(4);
      expect(ledgered()).toBe(4);
      const shown = JSON.stringify(agent.requests[0]);
      for (const place of ["file 1 of 3", "file 2 of 3", "file 3 of 3"])
        expect(shown).toContain(place);
    },
  );

  testWith(verified.Application)(
    "the second look finds a region, or its answer is unusable: 2 made, 2 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor);
      const agent = mockModel(verified.Agent);
      let made = 0;
      for (const second of [card, junk]) {
        redactor.thenReturn(card(), second());

        const error = await thrownBy(execute(app, verified.Start, { document: await picture(1) }));

        made += 2;
        expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
        expect(redactor.requests).toHaveLength(made);
        expect(billedByStep()).toBeCloseTo(2);
        expect(ledgered()).toBe(made);
      }
      expect(agent).toHaveBeenCalledTimes(0);
    },
  );

  testWith(single.Application)(
    "one look whose answer is unusable: 1 made, 1 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(junk());

      const error = await thrownBy(execute(app, single.Start, { document: await picture(1) }));

      expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
      expect(redactor.requests).toHaveLength(1);
      expect(billedByStep()).toBeCloseTo(1);
      expect(ledgered()).toBe(1);
    },
  );

  testWith(verified.Application)(
    "files 1 and 2 clean, file 3 fails its second look: 6 made, 6 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(
        ...[card(), none(), card(), none(), card(), card()],
      );

      const error = await thrownBy(
        execute(app, verified.Start, {
          document: await picture(1),
          pages: [await picture(2), await picture(3)],
        }),
      );

      expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
      expect(redactor.requests).toHaveLength(6);
      expect(billedByStep()).toBeCloseTo(6);
      expect(ledgered()).toBe(6);
    },
  );

  testWith(verified.Application)(
    "a block rule's kind: the policy's refusal, no second look — 1 made, 1 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(ssn());

      const error = await thrownBy(execute(app, verified.Start, { document: await picture(1) }));

      expect(error).toBeInstanceOf(PiiError.Refused);
      expect(error).toMatchObject({ refusal: "No SSN please." });
      expect(redactor.requests).toHaveLength(1);
      expect(billedByStep()).toBeCloseTo(1);
      expect(ledgered()).toBe(1);
    },
  );

  testWith(limited.Application)(
    "a budget the first file's calls exhaust stops the next call: 2 made, 2 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(card(), none());

      const error = await thrownBy(
        execute(app, limited.Start, { document: await picture(1), pages: [await picture(2)] }),
      );

      expect(error).toBeInstanceOf(LimitError.Budget);
      expect(redactor.requests).toHaveLength(2);
      expect(billedByStep()).toBeCloseTo(2);
      expect(ledgered()).toBe(2);
    },
  );

  testWith(limited.Application)(
    "a budget the first look exhausts stops the second: 1 made, 1 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(
        replyWith(region("card-number"), { cost: usd(2) }),
      );

      const error = await thrownBy(execute(app, limited.Start, { document: await picture(1) }));

      expect(error).toBeInstanceOf(LimitError.Budget);
      expect(redactor.requests).toHaveLength(1);
      expect(billedByStep()).toBeCloseTo(2);
      expect(ledgered()).toBe(1);
    },
  );

  for (const [what, target, family] of [
    ["blocks", guarded, GuardrailError.Blocked],
    ["cannot decide", broken, StepError.Guardrail],
  ] as const)
    testWith(target.Application)(
      `a guardrail that ${what} after the redaction: 2 made, 2 billed`,
      async ({ app, mockModel }) => {
        const redactor = mockModel(FileRedactor).thenReturn(card(), none());

        const error = await thrownBy(execute(app, target.Start, { document: await picture(1) }));

        expect(error).toBeInstanceOf(family);
        expect(redactor.requests).toHaveLength(2);
        expect(billedByStep()).toBeCloseTo(2);
        expect(ledgered()).toBe(2);
      },
    );
});

describe("a judge's reading of the files", () => {
  testWith(judgedApp.Application)(
    "reads the copy already made: 2 made, 2 billed",
    async ({ app, mockModel }) => {
      const redactor = mockModel(FileRedactor).thenReturn(card(), none());
      mockModel(judgedApp.Agent).thenReturn(replyWith("ok"));
      mockModel(GroundedJudge).thenReturn(replyWith("yes"));

      const result = await execute(app, judgedApp.Start, { document: await picture(1) });

      expect(redactor.requests).toHaveLength(2);
      expect(billed(result)).toBeCloseTo(2);
      expect(ledgered()).toBe(2);
    },
  );
});

describe("a tool result's files: calls made = calls billed", () => {
  testWith(verified.Application)(
    "a block rule's kind refuses the call, never the step: 2 + 1 made, 3 billed",
    async ({ app, mockModel }) => {
      FETCHABLE.set("scan", await picture(9));
      const redactor = mockModel(FileRedactor).thenReturn(card(), none(), ssn());
      const agent = mockModel(verified.Agent).thenReturn(
        callTool(FetchTool, { name: "scan" }),
        replyWith("refused"),
      );

      const result = await execute(app, verified.Start, { document: await picture(1) });

      expect(result.output).toEqual({ text: "refused" });
      // the rule's own words may name what it found: the model reads the refusal without them (#1763)
      expect(JSON.stringify(agent.requests[1])).toContain(refusedAnswerMessage());
      expect(JSON.stringify(agent.requests[1])).not.toContain("No SSN please.");
      expect(redactor.requests).toHaveLength(3);
      expect(billed(result)).toBeCloseTo(3);
      expect(ledgered()).toBe(3);
    },
  );

  testWith(verified.Application)(
    "a second look that finds a region withholds the answer, never fails the step (#1763): 2 + 2 made, 4 billed",
    async ({ app, mockModel }) => {
      FETCHABLE.set("scan", await picture(9));
      const redactor = mockModel(FileRedactor).thenReturn(card(), none(), card(), card());
      const agent = mockModel(verified.Agent).thenReturn(
        callTool(FetchTool, { name: "scan" }),
        replyWith("withheld"),
      );

      const result = await execute(app, verified.Start, { document: await picture(1) });

      expect(result.output).toEqual({ text: "withheld" });
      expect(JSON.stringify(agent.requests[1])).toContain("HAS run and what it did stands");
      expect(redactor.requests).toHaveLength(4);
      expect(billed(result)).toBeCloseTo(4);
      expect(ledgered()).toBe(4);
    },
  );
});

describe("across a pause and a recovery", () => {
  testWith(pausing.Application)(
    "the input's calls and a refused tool file's stay in the execution's spend: 3 made, 3 billed, none made again",
    async ({ app, recoverApp, mockModel }) => {
      FETCHABLE.set("scan", await picture(9));
      const redactor = mockModel(FileRedactor).thenReturn(card(), none(), ssn());
      mockModel(pausing.Agent).thenReturn(
        callTool(FetchTool, { name: "scan" }),
        callTool(NoteTool, { note: "n" }),
        replyWith("done"),
      );

      const paused = await execute(app, pausing.Start, { document: await picture(1) });
      const restarted = await recoverApp();
      const done = await restarted.resume(answerOf(paused, { approved: true }));

      expect(done.output).toEqual({ text: "done" });
      expect(redactor.requests).toHaveLength(3);
      expect(billed(done)).toBeCloseTo(3);
      expect(ledgered()).toBe(3);
    },
  );
});
