/**
 * #1763 — an error of a child workflow that has a `sensitive` field, in the spans of its parents that have none: the text
 * it quotes the field in is wrapped, kept and thrown again on its way up — through two levels, a parallel branch, an undo
 * and a resume on another instance — and no span shows it, nor any log line of the framework.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import {
  Action,
  Application,
  ExecutionStatus,
  ExternalTask,
  PiiAction,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { HIDDEN_ERROR_TEXT } from "../../src/pii/sensitive-names.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { ERROR_RECORDS_MASK } from "../../src/tracing/error-records.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  answerOf,
  execute,
  onStart,
  toAction,
  toExternalTask,
  toWorkflow,
} from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

const CARD = "4111-1111-1111-1111";

class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}
class QuestionDto {
  @Text({ prompt: "the question" })
  question!: string;
}
class ConfirmedDto {
  @Text({ prompt: "the answer" })
  answer!: string;
}
class CardDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

const base = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
} as const;

@Action({
  ...base,
  name: "read-card-action",
  description: "Reads the card",
  input: { note: NoteDto },
  output: CardDto,
})
class ReadCardAction {
  execute(): Promise<CardDto> {
    return Promise.resolve({ cardNumber: CARD });
  }
}
@Action({
  ...base,
  name: "charge-action",
  description: "Charges the card",
  input: { card: CardDto },
})
class ChargeAction {
  execute(): Promise<void> {
    return Promise.reject(new Error(`refused ${CARD}`));
  }
}
@Action({
  timeout: seconds(30),
  effect: "idempotent",
  name: "release-action",
  description: "Undoes the booking",
  input: { card: CardDto },
})
class ReleaseAction {
  execute(): Promise<void> {
    return Promise.reject(new Error(`cannot release ${CARD}`));
  }
}
@Action({
  ...base,
  name: "reserve-action",
  description: "Books",
  input: { card: CardDto },
  compensateWith: ReleaseAction,
})
class ReserveAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
@Action({ ...base, name: "quiet-action", description: "Nothing", input: { note: NoteDto } })
class QuietAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
@Action({
  ...base,
  name: "ask-action",
  description: "Writes the question",
  input: { note: NoteDto },
  output: QuestionDto,
})
class AskAction {
  execute(): Promise<QuestionDto> {
    return Promise.resolve({ question: "go on?" });
  }
}
@Action({
  ...base,
  name: "answer-action",
  description: "Reads the answer",
  input: { confirmed: ConfirmedDto },
})
class AnswerAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
@ExternalTask({
  name: "confirm-external-task",
  description: "Asks whether to go on",
  input: QuestionDto,
  output: ConfirmedDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
class ConfirmTask {}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: name, input: NoteDto });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: NoteDto });
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@startOf("leaf")
class LeafStart {}
@finishOf("leaf")
class LeafFinish {}
@Workflow({
  ...settings,
  name: "leaf-workflow",
  flow: [onStart(LeafStart).toAction(ReadCardAction).toAction(ChargeAction).toFinish(LeafFinish)],
})
class LeafWorkflow {}

@startOf("booking")
class BookingStart {}
@finishOf("booking")
class BookingFinish {}
@Workflow({
  ...settings,
  name: "booking-workflow",
  flow: [
    onStart(BookingStart)
      .toAction(ReadCardAction)
      .toAction(ReserveAction)
      .toAction(ChargeAction)
      .toFinish(BookingFinish),
  ],
})
class BookingWorkflow {}

@startOf("middle")
class MiddleStart {}
@finishOf("middle")
class MiddleFinish {}
@Workflow({
  ...settings,
  name: "middle-workflow",
  flow: [onStart(MiddleStart).toWorkflow(LeafWorkflow).toFinish(MiddleFinish)],
})
class MiddleWorkflow {}

@startOf("root")
class RootStart {}
@finishOf("root")
class RootFinish {}
@Workflow({
  ...settings,
  name: "root-workflow",
  flow: [onStart(RootStart).toWorkflow(MiddleWorkflow).toFinish(RootFinish)],
})
class RootWorkflow {}

@startOf("branches")
class BranchesStart {}
@finishOf("branches")
class BranchesFinish {}
@Workflow({
  ...settings,
  name: "branches-workflow",
  flow: [
    onStart(BranchesStart)
      .inParallel([toWorkflow(MiddleWorkflow), toAction(QuietAction)])
      .join()
      .toFinish(BranchesFinish),
  ],
})
class BranchesWorkflow {}

@startOf("trip")
class TripStart {}
@finishOf("trip")
class TripFinish {}
@Workflow({
  ...settings,
  name: "trip-workflow",
  flow: [onStart(TripStart).toWorkflow(BookingWorkflow).toFinish(TripFinish)],
})
class TripWorkflow {}

@startOf("asked")
class AskedStart {}
@finishOf("asked")
class AskedFinish {}
@Workflow({
  ...settings,
  name: "asked-workflow",
  flow: [
    onStart(AskedStart)
      .toAction(AskAction)
      .toExternalTask(ConfirmTask)
      .toAction(AnswerAction)
      .toWorkflow(MiddleWorkflow)
      .toFinish(AskedFinish),
  ],
})
class AskedWorkflow {}

@Application({
  name: "child-error-application",
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: "CHILD_ERROR_PII_SECRET" } }),
  workflows: [RootWorkflow, BranchesWorkflow, TripWorkflow, AskedWorkflow],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class ChildErrorApplication {}

const dir = mkdtempSync(join(tmpdir(), "agboss-child-error-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const exporter = new InMemorySpanExporter();
const started = (file: string) =>
  createTestAppWith(ChildErrorApplication, {
    tracerProvider: new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
    processEnv: {
      AGBOSS_SQLITE_TEST_PATH: join(dir, file),
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "child-error-test-idempotency-secret-0123456789",
      CHILD_ERROR_PII_SECRET: "child-error-test-pii-secret-0123456789",
    },
    handleSignals: false,
  });

beforeEach(() => {
  exporter.reset();
  resetLogged();
});

/** The spans that ended with an error, by the workflow of each. */
const failedSpans = () =>
  exporter
    .getFinishedSpans()
    .filter(({ events }) => events.some(({ name }) => name === "exception"));

const expectNoCard = (root: string): void => {
  // the parent's own spans ended with the child's error
  expect(failedSpans().map(({ attributes }) => attributes["agboss.workflow.name"])).toContain(root);
  const leaking = exporter
    .getFinishedSpans()
    .filter(({ attributes, events, status }) =>
      JSON.stringify([attributes, events, status]).includes(CARD),
    )
    .map(({ name, attributes }) => [name, attributes["agboss.workflow.name"]]);
  expect(leaking).toEqual([]);
  expect(logged.filter((entry) => JSON.stringify(entry).includes(CARD))).toEqual([]);
};

describe("#1763: a child's error in the spans of parents with no sensitive field", () => {
  it.each([
    ["two levels up", RootStart, "root-workflow"],
    ["through a parallel branch", BranchesStart, "branches-workflow"],
    ["through an undo that fails too", TripStart, "trip-workflow"],
  ])("%s: no span and no log line shows its text", async (_, start, workflow) => {
    const app = await started(`${workflow}.db`);
    try {
      await expect(execute(app, start, { note: "go" })).rejects.toThrow();
    } finally {
      await app.close();
    }
    expectNoCard(workflow);
  });

  it("after a resume on another instance of the application", async () => {
    const first = await started("asked.db");
    const paused = await execute(first, AskedStart, { note: "go" });
    await first.close();
    expect(paused.status).toBe(ExecutionStatus.Paused);

    const second = await started("asked.db");
    try {
      await expect(second.resume(answerOf(paused, { answer: "yes" }))).rejects.toThrow(CARD);
    } finally {
      await second.close();
    }
    expectNoCard("asked-workflow");
  });
});

describe("#1763: the errors a run's state keeps, in a span's texts", () => {
  const record = { name: "E", code: "e", message: `refused ${CARD}`, details: { said: CARD } };
  const shown = { ...record, message: HIDDEN_ERROR_TEXT, details: HIDDEN_ERROR_TEXT };

  it.each([
    ["a record with its cause", { ...record, cause: record }, { ...shown, cause: shown }],
    ["records in a list", { steps: [{ error: record }] }, { steps: [{ error: shown }] }],
    [
      "one in a JSON text",
      { kept: JSON.stringify({ error: record }) },
      { kept: JSON.stringify({ error: shown }) },
    ],
  ])("%s: hidden, its class and code kept", (_, value, expected) => {
    expect(JSON.parse(ERROR_RECORDS_MASK.hidden?.(JSON.stringify(value)) ?? "")).toEqual(expected);
  });

  it.each(['{"message":"hello","code":7}', '{"code":"a"}', "a message", '{"message":'])(
    "%j is no error's record: as it is",
    (text) => {
      expect(ERROR_RECORDS_MASK.hidden?.(text)).toBe(text);
    },
  );
});
