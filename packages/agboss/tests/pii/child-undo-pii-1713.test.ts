/**
 * #1713 (review: a child's undo read without the run's facts) — a child workflow's undo asks a `DecisionModel`
 * about a note that holds a `sensitive` value of the execution's context. Only the run's context values mask
 * it (no policy finds it). The child's undo reads with its run's contexts, key and tokens, as every other undo
 * does — the value never reaches the model; and a reading whose run's context values are unknown refuses
 * when the contexts declare a sensitive field (fail closed).
 */
import { describe, expect, it } from "vitest";
import {
  Action,
  Application,
  Decision,
  DecisionModel,
  ExecutionContext,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type Tracked,
} from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecideSpec } from "../../src/llm/gateway.js";
import { actionReadingOf } from "../../src/pii/action-reading.js";
import type { PiiMatch, PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { usageRecord } from "../helpers.js";

const CUSTOMER = "CUST-7731";
const EMAIL = "alice@example.com";

/** The execution's context: who it is for, sensitive. */
class CustomerContext extends ExecutionContext {
  @Text({ optional: true, sensitive: PiiAction.mask() })
  customer?: string;
}

@PiiPolicy({
  name: "address-mask-pii-policy",
  description: "Hides addresses from every model",
  rules: [PiiKind.Email.mask()],
})
class AddressMaskPiiPolicy {}

class ReservationDto {
  @Text({ prompt: "the reservation's note" })
  note!: string;
}

@Action({
  timeout: hours(1),
  name: "release-child-note-action",
  description: "Releases, asking a decision model about the note first",
  effect: "idempotent",
  input: { reservation: ReservationDto },
  deps: [DecisionModel],
})
class ReleaseChildNote {
  constructor(private readonly decisions: DecisionModel) {}

  async execute(input: { readonly reservation: Tracked<ReservationDto> }): Promise<void> {
    await this.decisions.decide({
      state: { note: input.reservation.note },
      questions: { done: Decision.boolean("Can it be released?") },
    });
  }
}

@Action({
  timeout: hours(1),
  name: "reserve-child-note-action",
  description: "Reserves, keeping the message as its note",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: ReservationDto,
  compensateWith: ReleaseChildNote,
})
class ReserveChildNote {
  execute(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<ReservationDto> {
    return Promise.resolve({ note: input.message.text });
  }
}

@Action({
  timeout: hours(1),
  name: "decline-child-note-action",
  description: "Fails: the child is undone",
  effect: "read-only",
  input: { reservation: ReservationDto },
  output: ReservationDto,
})
class DeclineChildNote {
  execute(): Promise<ReservationDto> {
    return Promise.reject(new Error("declined"));
  }
}

@WorkflowStart({
  name: "child-note-workflow-start",
  description: "A note",
  input: WorkflowStartTextDto,
})
class ChildNoteStart {}
@WorkflowFinish({ name: "child-note-workflow-finish", description: "Done", output: ReservationDto })
class ChildNoteFinish {}

@Workflow({
  name: "child-note-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ChildNoteStart)
      .toAction(ReserveChildNote)
      .toAction(DeclineChildNote)
      .toFinish(ChildNoteFinish),
  ],
})
class ChildNoteWorkflow {}

@WorkflowStart({
  name: "parent-note-workflow-start",
  description: "A note",
  input: WorkflowStartTextDto,
})
class ParentNoteStart {}
@WorkflowFinish({
  name: "parent-note-workflow-finish",
  description: "Done",
  output: ReservationDto,
})
class ParentNoteFinish {}

@Workflow({
  name: "parent-note-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ParentNoteStart).toWorkflow(ChildNoteWorkflow).toFinish(ParentNoteFinish)],
})
class ParentNoteWorkflow {}

@Application({
  name: "child-note-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ParentNoteWorkflow],
  executionContext: CustomerContext,
  piiPolicies: [AddressMaskPiiPolicy],
  budgets: TEST_BUDGETS,
})
class ChildNoteApplication {}

describe("#1713 review: a child's undo reads with its run's facts", () => {
  it("#1713 the sensitive context value in the child's undo's decision is masked, the address too", async () => {
    const decided: string[] = [];
    const gateway = {
      ...createScriptedGateway(new ScriptBook()),
      decide: (spec: DecideSpec) => {
        decided.push(JSON.stringify(spec.request));
        return Promise.resolve({
          answers: { done: { type: "boolean" as const, probability: 0.9 } },
          usage: { ...usageRecord(spec.caller, 0), ...ZERO_USAGE },
        });
      },
    };
    const app = await createTestAppWith(ChildNoteApplication, { gateway });

    await execute(
      app,
      ParentNoteStart,
      { text: `hold for ${CUSTOMER} at ${EMAIL}` },
      { execution: { customer: CUSTOMER } },
    ).catch(() => undefined);

    expect(decided).toHaveLength(1);
    expect(decided[0]).not.toContain(CUSTOMER);
    expect(decided[0]).not.toContain(EMAIL);
    await app.close();
  });
});

/** An email policy (a project detector) as one set. */
function emailSet(): PiiPolicySet {
  const meta: PiiPolicyMeta = {
    name: "email-pii-policy",
    action: PiiAction.mask(),
    deps: [],
    timeout: seconds(3),
  };
  const find = (text: string): readonly PiiMatch[] => {
    const at = text.indexOf(EMAIL);
    return at < 0 ? [] : [{ start: at, end: at + EMAIL.length }];
  };
  return new PiiPolicySet(
    [
      runtimePolicyOf({
        meta,
        instance: { findMatches: find },
        key: "k",
        clock: new VirtualClock(),
      }),
    ],
    "k",
  );
}

/** A workflow's PII runtime as an action's reading takes it. */
const runtimeOf = (hasSensitiveContexts: boolean) => ({
  workflowPolicies: emailSet(),
  contextValuesOf: () => [{ value: CUSTOMER, label: "customer", action: PiiAction.mask() }],
  hasSensitiveContexts,
});

describe("#1713 review: a run whose context values are unknown", () => {
  it("#1713 refuses every call when the contexts declare a sensitive field (fail closed)", async () => {
    const reading = actionReadingOf(runtimeOf(true), {});

    await expect(reading?.([`note ${CUSTOMER}`])).rejects.toBeInstanceOf(PiiError.Refused);
  });

  it("#1713 reads through the policies alone when no context field is sensitive", async () => {
    const reading = actionReadingOf(runtimeOf(false), {});

    const read = await reading?.([`write to ${EMAIL}`]);

    expect(read?.texts).toStrictEqual(["write to <email>"]);
  });

  it("#1713 with the run's contexts, their sensitive values are masked beside the policies' findings", async () => {
    const contexts = { tenant: { tenantId: "default", weight: 1 }, execution: {} };
    const reading = actionReadingOf(runtimeOf(true), { contexts });

    const read = await reading?.([`for ${CUSTOMER} at ${EMAIL}`]);

    expect(read?.texts[0]).not.toContain(CUSTOMER);
    expect(read?.texts[0]).not.toContain(EMAIL);
  });
});
