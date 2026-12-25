import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  listOf,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import type { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";

/**
 * #1850 — random trees of payments, up to three levels of child workflows deep: a step that pays, a child in the process of
 * its parent or on the queue, a join beside a branch that may fail. What the provider was asked is kept outside the trees.
 */

/** One attempt of a payment: the step it is of, where it runs, and how the test ends it. */
export interface Attempt {
  readonly action: string;
  readonly executionId: string;
  readonly instanceId: string;
  /** The step's key: one payment for the provider, however often it is asked. */
  readonly key: string;
  /** Whether the test may end it later than its abort: its process is a worker's, which waits for it. */
  readonly isDeaf: boolean;
  isOver: boolean;
  end(isPaid: boolean): void;
}

/** What the world outside the trees saw. */
export const world = {
  attempts: [] as Attempt[],
  /** The payments that moved money, by their key. */
  paid: new Map<string, Attempt>(),
  /** The refunds that went through: the payment's id, and the key each call had. */
  refunds: new Map<string, Set<string>>(),
  /** The payments whose refund the provider refuses. */
  refused: new Set<string>(),
  isRefundRefused: false,
  /** The joins whose flow went on after they failed, as the flow itself showed it. */
  excused: new Set<string>(),
  /** The branches beside the payments: `true` once the test let one fail, `false` once it let it go well. */
  siblings: new Map<string, { decided: Promise<boolean>; decide: (fails: boolean) => void }>(),
  /** Whether a payment aborted in the process of its parent went through all the same. */
  isPaidOnAbort: (): boolean => false,
  tell: (_what: string): void => undefined,
};

export function resetWorld(isPaidOnAbort: () => boolean, tell: (what: string) => void): void {
  world.tell = tell;
  world.attempts.length = 0;
  world.paid.clear();
  world.refunds.clear();
  world.refused.clear();
  world.siblings.clear();
  world.excused.clear();
  world.isRefundRefused = false;
  world.isPaidOnAbort = isPaidOnAbort;
}

/** The branch `name` as the test decides it, the same for each instance that runs it. */
export function siblingOf(name: string): {
  readonly decided: Promise<boolean>;
  readonly decide: (fails: boolean) => void;
} {
  const known = world.siblings.get(name);
  if (known !== undefined) return known;
  let decide = (_fails: boolean): void => undefined;
  const decided = new Promise<boolean>((resolve) => {
    decide = resolve;
  });
  const made = { decided, decide };
  world.siblings.set(name, made);
  return made;
}

const REPEATED = {
  timeout: hours(1),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
} as const;

@Action({
  timeout: hours(1),
  name: "refund-action",
  description: "Refunds the payment",
  effect: "idempotent",
  input: { payment: ItemResultDto },
  deps: [ExecutionContext],
})
export class RefundAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute({ payment }: { readonly payment: Tracked<ItemResultDto> }): Promise<void> {
    world.tell(`the refund of ${payment.name} is asked`);
    if (world.isRefundRefused) {
      world.refused.add(payment.name);
      return Promise.reject(new Error("the refund was refused"));
    }
    const keys = world.refunds.get(payment.name) ?? new Set<string>();
    world.refunds.set(payment.name, keys.add(this.executionContext.step.idempotencyKey));
    return Promise.resolve();
  }
}

/** One attempt under way until the test ends it, or its abort does. */
const paymentOf = (action: string, context: ExecutionContext, isDeaf: boolean) =>
  new Promise<ItemResultDto>((resolve, reject) => {
    const { executionId, signal, step, tenant } = context;
    const { instanceId } = tenant.application;
    const attempt: Attempt = {
      ...{ action, executionId, instanceId, key: step.idempotencyKey, isDeaf, isOver: false },
      end(isPaid) {
        if (this.isOver) return;
        this.isOver = true;
        if (!isPaid) {
          reject(new Error(`${action} was refused`));
          return;
        }
        world.paid.set(this.key, this);
        world.tell(`${action} went through`);
        resolve({ name: this.key });
      },
    };
    world.attempts.push(attempt);
    world.tell(`${action} begins on ${instanceId}`);
    if (isDeaf) return;
    signal.addEventListener("abort", () => {
      if (!attempt.isOver) world.tell(`${action} is aborted`);
      attempt.end(world.isPaidOnAbort());
    });
  });

/** A step that pays, of its own name. */
function payOf(name: string, isDeaf: boolean): Class {
  @Action({
    ...REPEATED,
    name: `${name}-action`,
    description: "Pays; refunded by its undo",
    input: { item: ItemDto },
    output: ItemResultDto,
    compensateWith: RefundAction,
    deps: [ExecutionContext],
  })
  class PayAction {
    constructor(private readonly executionContext: ExecutionContext) {}

    execute(_input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
      return paymentOf(`${name}-action`, this.executionContext, isDeaf);
    }
  }
  return PayAction;
}

/** Reads a payment the flow goes on after. */
function noteOf(name: string): Class {
  @Action({
    ...REPEATED,
    name: `${name}-action`,
    description: "Notes the payment",
    input: { payment: ItemResultDto },
  })
  class NoteAction {
    execute(_input: { readonly payment: Tracked<ItemResultDto> }): Promise<void> {
      return Promise.resolve();
    }
  }
  return NoteAction;
}

/** The branch beside a payment. */
function besideOf(name: string): Class {
  @Action({
    ...REPEATED,
    name: `${name}-action`,
    description: "Goes well or fails, as the test says",
    input: { item: ItemDto },
    output: ItemResultDto,
  })
  class BesideAction {
    async execute(_input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
      if (await siblingOf(name).decided) throw new Error(`${name} failed`);
      return { name };
    }
  }
  return BesideAction;
}

function afterOf(name: string): Class {
  @Action({
    ...REPEATED,
    name: `${name}-action`,
    description: "Runs only when the join succeeded",
    input: { items: listOf(ItemResultDto) },
    output: ItemResultDto,
  })
  class AfterAction {
    execute(input: {
      readonly items: readonly Tracked<ItemResultDto>[];
    }): Promise<ItemResultDto> {
      return Promise.resolve({ name: input.items.map((item) => item.name)
        .join("+") });
    }
  }
  return AfterAction;
}

/** A payment and the joins it is under, from the outermost: a failed one gives it up. */
export interface Paying {
  readonly action: string;
  readonly under: readonly string[];
}

/** A random tree: its root's start and workflow, what it can pay, and its story. */
export interface Tree {
  readonly start: Class;
  readonly workflow: Class;
  readonly payments: readonly Paying[];
  readonly text: string;
}

interface Place {
  readonly name: string;
  readonly depth: number;
  readonly under: readonly string[];
  /** Whether a worker runs it: queued, or below one that is. */
  readonly isQueued: boolean;
  readonly placement: ChildPlacement | undefined;
}

const DEPTH = 3;

/** One workflow of a tree and all below it. */
function treeOf(rng: FuzzRng, place: Place): Tree {
  const { name, depth, under, isQueued, placement } = place;
  const payments: Paying[] = [];
  const pay = (part: string, below: readonly string[]): Class => {
    payments.push({ action: `${name}-${part}-action`, under: below });
    return payOf(`${name}-${part}`, isQueued);
  };
  const child = (part: string, below: readonly string[]): Tree => {
    const isOnQueue = rng.next() < 0.5;
    const made = treeOf(rng, {
      name: `${name}-${part}`,
      depth: depth + 1,
      under: below,
      isQueued: isQueued || isOnQueue,
      placement: isOnQueue ? ChildPlacement.AnyWorker : ChildPlacement.CurrentProcess,
    });
    payments.push(...made.payments);
    return made;
  };
  const canLaunch = depth < DEPTH;

  @WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto })
  class Start {}
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto })
  class Finish {}
  const shared = {
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
    ...{ version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, name: `${name}-workflow` },
    ...(placement === undefined ? {} : { placement }),
  } as const;

  // the root always joins: a tree that only fails or is cancelled is undone as a whole
  if (depth === 0 || (canLaunch && rng.next() < 0.45)) {
    const join = `${name}-beside`;
    const below = [...under, join];
    const branches = [...Array(rng.int(1, 2))
      .keys()].map((index) => {
      const part = `b${String(index)}`;
      if (canLaunch && rng.next() < 0.75) {
        const made = child(part, below);
        return { branch: toWorkflow(made.workflow), text: made.text };
      }
      return { branch: toAction(pay(part, below)), text: "pay" };
    });
    @WorkflowFinish({
      name: `${name}-failed-workflow-finish`,
      description: "The item, after its join failed",
      output: ItemResultDto,
    })
    class Failed {}
    @Action({
      ...REPEATED,
      name: `${name}-excuse-action`,
      description: "Goes on after the failed join",
      input: { item: ItemDto },
      output: ItemResultDto,
    })
    class ExcuseAction {
      execute({ item }: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
        world.excused.add(join);
        return Promise.resolve({ name: `excused ${item.name}` });
      }
    }
    @Workflow({
      ...shared,
      flow: [
        onStart(Start)
          .inParallel([...branches.map(({ branch }) => branch), toAction(besideOf(join))])
          .join()
          .onError(StepError, toAction(ExcuseAction)
            .toFinish(Failed))
          .toAction(afterOf(`${name}-after`))
          .toFinish(Finish),
      ],
    })
    class Joining {}
    const text = `join(${branches.map((each) => each.text)
      .join(", ")})`;
    return { start: Start, workflow: Joining, payments, text: textOf(place, text) };
  }
  if (!canLaunch || rng.next() < 0.4) {
    @Workflow({ ...shared, flow: [onStart(Start)
      .toAction(pay("pay", under))
      .toFinish(Finish)] })
    class Paid {}
    return { start: Start, workflow: Paid, payments, text: textOf(place, "pay") };
  }
  const before = rng.next() < 0.5 ? pay("first", under) : undefined;
  const made = child("c", under);
  const first =
    before === undefined
      ? onStart(Start)
      : onStart(Start)
          .toAction(before)
          .toAction(noteOf(`${name}-note`));
  @Workflow({ ...shared, flow: [first.toWorkflow(made.workflow)
    .toFinish(Finish)] })
  class Launching {}
  const text = before === undefined ? made.text : `pay, ${made.text}`;
  return { start: Start, workflow: Launching, payments, text: textOf(place, text) };
}

const textOf = ({ placement }: Place, body: string): string =>
  placement === undefined
    ? body
    : `${placement === ChildPlacement.AnyWorker ? "queued" : "here"}(${body})`;

/** The application of one random tree. */
export function searchApplicationOf(rng: FuzzRng): Tree & { readonly application: Class } {
  const place = { name: "t", depth: 0, under: [], isQueued: false, placement: undefined };
  const tree = treeOf(rng, place);
  @Application({
    name: "lost-effects-application",
    version: "1.0.0",
    workflows: [tree.workflow],
    providers: [RecordingLogger],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(2) },
    executionLimits: { compensationTimeout: seconds(30) },
  })
  class SearchApplication {}
  return { ...tree, application: SearchApplication };
}
