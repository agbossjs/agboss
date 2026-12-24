/**
 * #1713 — an undo the recovery sweep finishes on another instance reads through its workflow's PII policies
 * with the application's. The root reserves (its undo asks a `DecisionModel` about the reservation's note,
 * which holds an address) and then fails; its holder starts the undo and dies at the undo's gate. The other
 * instance's sweep takes the tree over and runs the undo with no step context: what the decision model is
 * sent holds no address — the policies of the workflow the tree's record names, as loaded on that instance.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import {
  Action,
  Decision,
  DecisionModel,
  ExecutionContext,
  Injectable,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type Tracked,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionLeaseLostError } from "../../src/index.js";
import type { DecideSpec } from "../../src/llm/gateway.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import { testWith } from "../../src/testing/index.js";
import {
  TestDecisionsModelProvider,
  TestModelProvider,
} from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { usageRecord } from "../helpers.js";
import {
  MortalExecutionLeaseRepository,
  StampedExecutionRecordRepository,
  kill,
  resetRecovery,
} from "../infrastructure/fixtures/recovery.workflow.js";

const EMAIL = "alice@example.com";

/** Every decision the undo asked, as its gateway was sent it, and on which instance. */
const asked: { readonly instanceId: string; readonly request: string }[] = [];

// the scripted gateway's decisions: the undo's are kept and answered, any other goes on as scripted
vi.mock("../../src/testing/scripted-decisions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/testing/scripted-decisions.js")>();
  return {
    ...original,
    scriptedDecide: (...args: Parameters<typeof original.scriptedDecide>) => {
      const spec: DecideSpec = args[2];
      // the only decision of the application is the undo's
      if (!spec.caller.startsWith("decision:")) return original.scriptedDecide(...args);
      asked.push({ instanceId: currentInstance.id, request: JSON.stringify(spec.request) });
      return Promise.resolve({
        answers: { done: { type: "boolean" as const, probability: 0.9 } },
        usage: { ...usageRecord(spec.caller, 0), ...ZERO_USAGE },
      });
    },
  };
});

/** The instance of the undo running now (read by the decision's recorder). */
const currentInstance = { id: "" };

const CUSTOMER = "CUST-5512";

/** The execution's context: who it is for, sensitive. */
class CustomerContext extends ExecutionContext {
  @Text({ optional: true, sensitive: PiiAction.mask() })
  customer?: string;
}

@PiiPolicy({
  name: "address-pii-policy",
  description: "Hides addresses from every model",
  rules: [PiiKind.Email.mask()],
})
class AddressPiiPolicy {}

/** The undo's gate: the first undo waits there until its run is stopped, the next passes. */
@Injectable()
class ReleaseGate {
  pass(_signal: AbortSignal): Promise<void> {
    return Promise.resolve();
  }
}

class ReservationDto {
  @Text({ prompt: "the reservation's note" })
  note!: string;
}

@Action({
  timeout: hours(1),
  name: "release-note-action",
  description: "Releases the reservation, asking a decision model about its note first",
  effect: "idempotent",
  input: { reservation: ReservationDto },
  deps: [DecisionModel, ReleaseGate, ExecutionContext],
})
class ReleaseNote {
  constructor(
    private readonly decisions: DecisionModel,
    private readonly gate: ReleaseGate,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: { readonly reservation: Tracked<ReservationDto> }): Promise<void> {
    await this.gate.pass(this.executionContext.signal);
    currentInstance.id = this.executionContext.tenant.application.instanceId;
    await this.decisions.decide(
      {
        state: { note: input.reservation.note },
        questions: { done: Decision.boolean("Can it be released?") },
      },
      { modelProvider: TestDecisionsModelProvider },
    );
  }
}

@Action({
  timeout: hours(1),
  name: "reserve-note-action",
  description: "Reserves, keeping the message as its note",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: ReservationDto,
  compensateWith: ReleaseNote,
})
class ReserveNote {
  execute(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<ReservationDto> {
    return Promise.resolve({ note: input.message.text });
  }
}

class DeclinedError extends Error {}

@Action({
  timeout: hours(1),
  name: "decline-note-action",
  description: "Fails: the tree is undone",
  effect: "read-only",
  input: { reservation: ReservationDto },
  output: ReservationDto,
})
class DeclineNote {
  execute(): Promise<ReservationDto> {
    return Promise.reject(new DeclinedError("declined"));
  }
}

@WorkflowStart({
  name: "note-undo-workflow-start",
  description: "A note",
  input: WorkflowStartTextDto,
})
class NoteUndoStart {}
@WorkflowFinish({ name: "note-undo-workflow-finish", description: "Done", output: ReservationDto })
class NoteUndoFinish {}

@Workflow({
  name: "note-undo-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(NoteUndoStart).toAction(ReserveNote).toAction(DeclineNote).toFinish(NoteUndoFinish),
  ],
  providers: [ReleaseGate],
})
class NoteUndoWorkflow {}

@Application({
  name: "note-undo-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [NoteUndoWorkflow],
  piiPolicies: [AddressPiiPolicy],
  executionContext: CustomerContext,
  providers: [
    TestModelProvider,
    TestDecisionsModelProvider,
    MortalExecutionLeaseRepository,
    StampedExecutionRecordRepository,
  ],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: seconds(60) },
})
class NoteUndoApplication {}

const pair = testWith(NoteUndoApplication, { storage: "listed", instances: 2 });

beforeEach(() => {
  resetRecovery();
  asked.length = 0;
  currentInstance.id = "";
});

describe("#1713: an undo the recovery sweep finishes on another instance", () => {
  pair(
    "#1713 reads through the workflow's and the application's policies: the decision holds no address",
    async ({ apps, clock, mockService }) => {
      const gate = mockService(ReleaseGate);
      const passes: string[] = [];
      gate.pass.mockImplementation((signal: AbortSignal) => {
        passes.push("pass");
        if (passes.length > 1) return Promise.resolve();
        // the dying holder's undo waits here until its run is stopped
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        });
      });
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await first.ready();
      await second.ready();
      const run = execute(
        first,
        NoteUndoStart,
        { text: `hold for ${CUSTOMER} at ${EMAIL}` },
        { threadId: "t-1", execution: { customer: CUSTOMER } },
      );
      run.catch(() => undefined);
      await vi.waitFor(() => {
        expect(passes).toHaveLength(1);
      });

      kill("instance-1");
      await clock.advance(seconds(10));
      await expect(run).rejects.toBeInstanceOf(ExecutionLeaseLostError);
      for (let step = 0; step < 12 && asked.length === 0; step += 1) {
        await clock.advance(seconds(10));
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(passes).toHaveLength(2);
      expect(asked).toHaveLength(1);

      expect(asked[0]?.instanceId).not.toBe("instance-1");
      expect(asked[0]?.request).not.toContain(EMAIL);
      // the run's sensitive context value, read from the tree's checkpoint on that instance
      expect(asked[0]?.request).not.toContain(CUSTOMER);
      expect(asked[0]?.request).toContain("<email>");
    },
  );
});
