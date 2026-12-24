/**
 * #1763 — a card the run holds in a `sensitive` field, quoted without the field's name by a gateway's refusal: the kept
 * history shows no trace of it in any text — of the step, of the execution, of a child and of its parent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import {
  Action,
  Application,
  ExecutionHistoryRepository,
  PiiAction,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

const CARD = "4111-1111-1111-1111";

class CardDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}
class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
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
@Action({ ...base, name: "charge-action", description: "Charges", input: { card: CardDto } })
class ChargeAction {
  execute(): Promise<void> {
    return Promise.reject(new Error(`refused ${CARD}`));
  }
}
@Action({ ...base, name: "tell-action", description: "Tells", input: { note: NoteDto } })
class TellAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: name, input: NoteDto });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: NoteDto });
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@startOf("charge")
class ChargeStart {}
@finishOf("charge")
class ChargeFinish {}
@Workflow({
  ...settings,
  name: "charge-workflow",
  flow: [
    onStart(ChargeStart).toAction(ReadCardAction).toAction(ChargeAction).toFinish(ChargeFinish),
  ],
})
class ChargeWorkflow {}

@startOf("guarded")
class GuardedStart {}
@finishOf("guarded")
class GuardedFinish {}
@Workflow({
  ...settings,
  name: "guarded-workflow",
  flow: [
    onStart(GuardedStart)
      .toAction(ReadCardAction)
      .toAction(ChargeAction)
      .onError(Error, toAction(TellAction).toFinish(GuardedFinish))
      .toFinish(GuardedFinish),
  ],
})
class GuardedWorkflow {}

/** Declares no sensitive field itself. */
@startOf("parent")
class ParentStart {}
@finishOf("parent")
class ParentFinish {}
@Workflow({
  ...settings,
  name: "parent-workflow",
  flow: [onStart(ParentStart).toWorkflow(ChargeWorkflow).toFinish(ParentFinish)],
})
class ParentWorkflow {}

@Application({
  name: "known-values-application",
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: "KNOWN_VALUES_PII_SECRET" } }),
  workflows: [ChargeWorkflow, GuardedWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class KnownValuesApplication {}

const directory = mkdtempSync(join(tmpdir(), "agboss-known-values-"));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("#1763: a refusal that quotes a card without its field's name", () => {
  it.each([
    ["ends the execution", ChargeStart, "failed"],
    ["is taken by a side path", GuardedStart, "finished"],
    ["ends a child and its parent", ParentStart, "failed"],
  ])("%s: the history says <card-number>", async (_, start, status) => {
    const app = await createTestAppWith(KnownValuesApplication, {
      processEnv: {
        AGBOSS_SQLITE_TEST_PATH: join(directory, `${start.name}.db`),
        AGBOSS_SQLITE_TEST_IDEMPOTENCY: "known-values-test-idempotency-secret-0123456789",
        KNOWN_VALUES_PII_SECRET: "known-values-test-pii-secret-0123456789",
      },
      handleSignals: false,
    });
    try {
      await execute(app, start, { note: `pay with ${CARD}` }, { threadId: "t" }).catch(
        () => undefined,
      );
      const [record] = await app
        .resolve(ExecutionHistoryRepository)
        .findAllByTenantIdAndThreadId("default", "t");
      expect(record?.status).toBe(status);
      const { input, ...rest } = record ?? {};
      expect(JSON.stringify(rest)).toContain("refused <card-number>");
      expect(JSON.stringify(rest)).not.toContain(CARD);
      // a parent holds no card: what its caller wrote in a note is for the PII policies
      if (start !== ParentStart) expect(input).toEqual({ note: "pay with <card-number>" });
    } finally {
      await app.close();
    }
  });
});
