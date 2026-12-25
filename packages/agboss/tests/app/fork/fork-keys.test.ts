/**
 * #1621 — the keys a live fork sends its calls under are its own: of a step, of its undo, of a child's step and of that one's undo.
 * No call of the fork is answered by the source's record, and the fork never undoes what only the source did.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Text } from "../../../src/dto/index.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../helpers/flow.js";

/** What the other system got, in order: the key it was sent (a digest), and the key of the step that sent it. */
const sent: { readonly key: string; readonly step: string }[] = [];
const flags = { payFails: false };

class TripDto {
  @Text({ prompt: "the trip" })
  tripId!: string;
}

const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const writes = { effect: "idempotent", timeout: hours(1), input: { trip: TripDto } } as const;

/** A call under the step's own key: it is sent only when no record of that key answers it. */
const told = (
  idempotency: Idempotency,
  context: ExecutionContext,
  name: string,
): Promise<unknown> =>
  idempotency.sendOnce({
    name,
    target: "agency",
    operation: name,
    request: {},
    send: ({ idempotencyKey }) => {
      sent.push({ key: idempotencyKey, step: context.step.idempotencyKey });
      return { done: name };
    },
    timeout: minutes(2),
    ttl: hours(48),
    recovery: OutboundRecovery.permanentLookup(() => Reconciliation.completed({ done: name })),
  });

@Action({
  ...writes,
  name: "unpack-action",
  description: "Unpacks",
  deps: [Idempotency, ExecutionContext],
})
class UnpackAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<void> {
    await told(this.idempotency, this.context, "unpack");
  }
}
@Action({
  ...writes,
  name: "pack-action",
  description: "Packs",
  deps: [Idempotency, ExecutionContext],
  compensateWith: UnpackAction,
})
class PackAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<void> {
    await told(this.idempotency, this.context, "pack");
  }
}
@Action({
  ...writes,
  name: "cancel-room-action",
  description: "Cancels",
  deps: [Idempotency, ExecutionContext],
})
class CancelRoomAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<void> {
    await told(this.idempotency, this.context, "cancel-room");
  }
}
@Action({
  ...writes,
  name: "book-room-action",
  description: "Books",
  output: TripDto,
  deps: [Idempotency, ExecutionContext],
  compensateWith: CancelRoomAction,
})
class BookRoomAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<TripDto> {
    await told(this.idempotency, this.context, "book-room");
    return { tripId: "booked" };
  }
}
@Action({
  name: "pay-trip-action",
  description: "Ends the trip, or fails",
  effect: "read-only",
  timeout: hours(1),
  input: { trip: TripDto },
  output: TripDto,
})
class PayTripAction {
  execute(): TripDto {
    if (flags.payFails) throw new Error("no money");
    return { tripId: "paid" };
  }
}

@WorkflowStart({ name: "room-workflow-start", description: "A room", input: TripDto })
class RoomStart {}
@WorkflowFinish({ name: "room-workflow-finish", description: "Booked", output: TripDto })
class RoomFinish {}
@Workflow({
  ...common,
  name: "room-workflow",
  flow: [onStart(RoomStart).toAction(BookRoomAction).toFinish(RoomFinish)],
})
class RoomWorkflow {}

@WorkflowStart({ name: "trip-workflow-start", description: "A trip", input: TripDto })
class TripStart {}
@WorkflowFinish({ name: "trip-workflow-finish", description: "Gone", output: TripDto })
class TripFinish {}
@Workflow({
  ...common,
  name: "trip-workflow",
  flow: [
    onStart(TripStart)
      .toAction(PackAction)
      .toWorkflow(RoomWorkflow)
      .toAction(PayTripAction)
      .toFinish(TripFinish),
  ],
})
class TripWorkflow {}

@Application({
  name: "fork-keys-application",
  version: "1.0.0",
  retention: { executionRecords: hours(24) },
  workflows: [TripWorkflow],
  budgets: TEST_BUDGETS,
})
class TripApplication {}

const test = testWith(TripApplication);

const PACK = "pack-action:1";
const UNPACK = `${PACK}:compensation`;
const BOOK = "book-room-action:1";
const CANCEL = `${BOOK}:compensation`;

interface SentKeys {
  /** The keys the other system got. */
  readonly keys: readonly string[];
  /** Which executions sent them, the root first. */
  readonly ids: readonly string[];
  /** What follows the execution's id in each step's key. */
  readonly steps: readonly string[];
}

/** What was sent since the last call. */
function keysSent(): SentKeys {
  const all = sent.splice(0).map(({ key, step }) => {
    // a child's id has colons of its own: the step is what the key ends with
    const at = step.search(/[^:]+:\d+(?::compensation)?$/u);
    return { key, id: step.slice(0, at - 1), step: step.slice(at) };
  });
  return {
    keys: all.map(({ key }) => key),
    ids: [...new Set(all.map(({ id }) => id))],
    steps: all.map(({ step }) => step),
  };
}

/** No key and no execution of the fork is one of the source's. */
function expectOwn(fork: SentKeys, source: SentKeys): void {
  for (const own of ["keys", "ids"] as const)
    expect(fork[own].filter((one) => source[own].includes(one))).toEqual([]);
}

/** Forks for real from the step on, with its writes named; the fork then fails at the payment and undoes what it did. */
const forkFails = async (
  app: WorkflowFixtures["app"],
  executionId: string,
  { fromStep, writes: acknowledged }: { readonly fromStep: string; readonly writes: string[] },
): Promise<void> => {
  const error: unknown = await app
    .fork({
      executionId,
      fromStep,
      dryRun: false,
      acknowledgeNonIdempotentEffects: acknowledged,
    })
    .catch((thrown: unknown) => thrown);
  // it began, and ended as its source would: no refusal of the fork
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toMatchObject({ code: expect.stringMatching(/^fork\./u) as string });
};

beforeEach(() => {
  sent.length = 0;
  flags.payFails = false;
});

describe("#1621: the keys of a live fork", () => {
  test("of a source that undid everything: each step, each undo and the child's are sent again, under other ids", async ({
    app,
  }) => {
    flags.payFails = true;
    await execute(app, TripStart, { tripId: "t1" }).catch(() => undefined);
    const source = keysSent();
    const [executionId = ""] = source.ids;
    expect(source.steps.toSorted()).toEqual([BOOK, CANCEL, PACK, UNPACK].toSorted());
    // the child has an id of its own
    expect(source.ids).toHaveLength(2);

    await forkFails(app, executionId, {
      fromStep: "pack-action",
      writes: ["pack-action", "room-workflow/book-room-action"],
    });

    const fork = keysSent();
    expect(fork.steps).toEqual(source.steps);
    expect(fork.ids).toHaveLength(2);
    expectOwn(fork, source);
  });

  test("past a step of the source that can be undone: a fork that fails undoes its own child's work and nothing of the source", async ({
    app,
  }) => {
    const { executionId } = await execute(app, TripStart, { tripId: "t1" });
    const source = keysSent();
    expect(source.steps).toEqual([PACK, BOOK]);
    expect(source.ids).toContain(executionId);
    flags.payFails = true;

    await forkFails(app, executionId, {
      fromStep: "room-workflow",
      writes: ["room-workflow/book-room-action"],
    });

    const fork = keysSent();
    expect(fork.steps).toEqual([BOOK, CANCEL]);
    expect(fork.ids).toHaveLength(1);
    expectOwn(fork, source);
  });
});
