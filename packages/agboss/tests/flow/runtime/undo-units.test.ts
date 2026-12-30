import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { fencedRefusalOf } from "../../../src/app/lease-lost.js";
/**
 * #633 (undo shard) — one automatic undo (`undone`, `undo.ts`) on its own, on a site of its own:
 * an entry with no undo action to run, an undo action that is no action, the observers around it
 * (none listed too), a failure recorded and a fenced write handed over, the holder's fence before
 * it, a clean-up signal a cancel never aborts but a hand-over does — and nothing of it (a timer, a
 * listener) left once the undo returned.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Action, PiiAction } from "../../../src/index.js";
import { Text } from "../../../src/dto/index.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { ExecutionLeaseLostError, scopeKeyOf } from "../../../src/app/lease-lost.js";
import { InterruptReason } from "../../../src/app/interrupt-types.js";
import { keepStepHold } from "../../../src/flow/context/step-hold.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import { damagedCall } from "../../../src/app/hold-reason.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { racedWith } from "../../../src/flow/runtime/compensation/undo-timeout.js";
import {
  undone as undoneOrCut,
  type CutUndoSpend,
  type Undone,
  type UndoSite,
} from "../../../src/flow/runtime/compensation/undo.js";
import { currentFrame } from "../../../src/flow/context/frame.js";
import { HandOverSite } from "../../../src/infrastructure/execution-audit-log.repository.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { ms, seconds, type Milliseconds } from "../../../src/units/index.js";
import { entryOf } from "./fixtures/compensation-entries.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";

/** What the undo action does, set by each test. */
const behaviour = vi.hoisted(() => ({
  run: (_signal: AbortSignal): Promise<unknown> => Promise.resolve(),
  signals: [] as AbortSignal[],
}));

@Action({
  timeout: seconds(30),
  name: "cancel-booking-action",
  description: "Cancels the booking",
  effect: "idempotent",
  deps: [FencedEffectRepository],
  input: {},
})
class CancelBookingAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "book-action",
  description: "Books",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: CancelBookingAction,
})
class BookAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  name: "slow-cancel-action",
  description: "Cancels, on its own bound",
  effect: "idempotent",
  input: {},
  timeout: seconds(5),
})
class SlowCancelAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "slow-book-action",
  description: "Books",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: SlowCancelAction,
})
class SlowBookAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  name: "long-cancel-action",
  description: "Cancels, on a bound past the application's",
  effect: "idempotent",
  input: {},
  timeout: seconds(60),
})
class LongCancelAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "long-book-action",
  description: "Books",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: LongCancelAction,
})
class LongBookAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  name: "inheriting-cancel-action",
  description:
    "Cancels, with no bound of its own: the application's compensationTimeout is its bound",
  effect: "idempotent",
  input: {},
})
class InheritingCancelAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "inheriting-book-action",
  description: "Books",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: InheritingCancelAction,
})
class InheritingBookAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

class RefDto {
  @Text({ prompt: "booking reference" }) ref!: string;
}

class SecretRefDto {
  @Text({ prompt: "card secret", sensitive: PiiAction.mask() }) cardNumber!: string;
}

@Action({
  timeout: seconds(30),
  name: "ref-cancel-action",
  description: "Cancels a booking by reference",
  effect: "idempotent",
  input: { ref: RefDto },
})
class RefCancelAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "ref-book-action",
  description: "Books with a reference",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: RefCancelAction,
})
class RefBookAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "plain-action",
  description: "Nothing to undo",
  effect: "read-only",
  input: {},
})
class PlainAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "odd-action",
  description: "Undone by a class that is no action",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  compensateWith: Object as never,
})
class OddAction {
  execute(): Promise<unknown> {
    return Promise.resolve();
  }
}

/** The undo action's instance: it runs `behaviour.run` on its frame's clean-up signal. */
const runningUndo = {
  execute: () => {
    const signal = currentFrame()?.execution.signal ?? new AbortController().signal;
    behaviour.signals.push(signal);
    return behaviour.run(signal);
  },
};

/** A clock that keeps the signal of every sleep. */
class RecordingClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];

  override sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

interface SiteOptions {
  readonly instance?: unknown;
  readonly observer?: UndoSite["observer"];
  readonly signal?: AbortSignal;
  readonly lease?: UndoSite["execution"]["lease"];
  readonly clock?: VirtualClock;
  readonly interruptTimeout?: Milliseconds;
  readonly dtos?: ReadonlyMap<string, unknown>;
  readonly prices?: UndoSite["prices"];
}

function siteOf(options: SiteOptions = {}): UndoSite {
  const undoable: readonly (readonly [string, unknown])[] = [
    ["book-action", BookAction],
    ["ref-book-action", RefBookAction],
    ["slow-book-action", SlowBookAction],
    ["long-book-action", LongBookAction],
    ["inheriting-book-action", InheritingBookAction],
    ["plain-action", PlainAction],
    ["odd-action", OddAction],
    ["not-an-action", Object],
  ];
  const declaration = { kind: ComponentKind.Action };
  const exits = { next: undefined, cases: new Map(), routes: new Map(), errors: [] };
  const nodes = new Map(
    undoable.map(([name, component]) => [name, { component, declaration, exits }]),
  );
  const instance = "instance" in options ? options.instance : runningUndo;
  const site: UndoSite = {
    graph: { nodes, dtos: options.dtos ?? new Map() } as never,
    container: { get: () => instance as never },
    components: new Map(),
    observer: options.observer,
    run: {},
    execution: {
      executionId: "root-1",
      threadId: "thread-1",
      ownerId: undefined,
      signal: options.signal ?? new AbortController().signal,
      workflow: { name: "desk-workflow", version: "1.0.0", startedVersion: "1.0.0" },
      tenant: { tenantId: "acme" },
      values: {},
      lease: options.lease,
    } as never,
    clock: options.clock ?? new VirtualClock(),
    timeout: seconds(15),
    interruptTimeout: options.interruptTimeout,
    stepEntries: undefined,
    reason: CompensationReason.ExecutionFailed,
    ...(options.prices === undefined ? {} : { prices: options.prices }),
  };
  return site;
}

const PAID = recordToolCost("pay-api", 0.25);

const BOOKED = entryOf("root-1:book-action:1", {
  action: "book-action",
  compensator: "cancel-booking-action",
});

const NO_ASKS = {
  isLeft: false,
  isWholeRoot: () => Promise.resolve(false),
  isEnding: true,
  covers: () => true,
  entries: () => [],
};

/** The undo, by a caller whom what a cut one spent does not concern. */
const undone = (
  entry: CompensationEntry,
  site: UndoSite,
  asks = NO_ASKS,
  cut: CutUndoSpend = () => undefined,
) => undoneOrCut(entry, site, asks, cut);

/** An observer that records each hook it gets, with the event. */
function observerOf() {
  const seen: [string, Record<string, unknown>][] = [];
  const hook = (name: string) => (event: Record<string, unknown>) => {
    seen.push([name, event]);
    return Promise.resolve();
  };
  const observer = {
    onCompensationStart: hook("onCompensationStart"),
    onActionStart: hook("onActionStart"),
    onActionEnd: hook("onActionEnd"),
    onCompensationEnd: hook("onCompensationEnd"),
  };
  return { seen, observer: observer as never };
}

/** The undo of an entry with no effect of a business key: nothing is asked before it. */
async function undoneBy(entry: CompensationEntry, site: UndoSite): Promise<Undone> {
  const ran = await undone(entry, site, NO_ASKS);
  if (!("record" in ran)) throw new Error("the undo was left to a person");
  return ran;
}

beforeEach(() => {
  behaviour.run = () => Promise.resolve(undefined);
  behaviour.signals.length = 0;
});

describe("#633: what an entry is undone by", () => {
  it.each([
    ["an action no node of the graph has", "unknown-action"],
    ["a node that is no action", "not-an-action"],
    ["an action without compensateWith", "plain-action"],
    ["an action whose compensateWith is no action", "odd-action"],
  ])("%s: a TypeError naming the action", async (_case, action) => {
    const entry = { ...BOOKED, action };

    await expect(undoneBy(entry, siteOf())).rejects.toThrow(
      new TypeError(`${action} has no compensateWith action to undo it`),
    );
  });

  it.each([
    ["null", null],
    ["an object without execute", {}],
    ["an object whose execute is no function", { execute: "run" }],
    ["a function with an execute method", Object.assign(() => undefined, { execute: () => 1 })],
  ])(
    "an undo action instance that is %s: a TypeError naming the undo action",
    async (_c, instance) => {
      await expect(undoneBy(BOOKED, siteOf({ instance }))).rejects.toThrow(
        new TypeError("cancel-booking-action has no execute(input)"),
      );
    },
  );
});

describe("#1609: the declared prices of an undo's calls", () => {
  /** The services the undo action finds in its frame. */
  const servicesOf = async (options: SiteOptions) => {
    let services: NonNullable<ReturnType<typeof currentFrame>>["services"] | undefined;
    behaviour.run = () => {
      services = currentFrame()?.services;
      return Promise.resolve();
    };
    await undoneBy(BOOKED, siteOf(options));
    return services;
  };

  it("are held and booked with the budgets of the tree, and refused by none", async () => {
    const undoHold = vi.fn();
    const prices = {
      bookOnce: vi.fn(),
      countersNow: vi.fn(() => []),
      hold: vi.fn(() => undoHold),
      releaseReservation: vi.fn(),
    } satisfies NonNullable<UndoSite["prices"]>;

    const services = await servicesOf({ prices });

    expect(services?.reserveBudget?.("key-1", 0.5, [])).toBe(undoHold);
    expect(prices.hold).toHaveBeenCalledExactlyOnceWith("key-1", 0.5, []);
    await services?.bookOnce?.(PAID, [], "key-1");
    expect(prices.bookOnce).toHaveBeenCalledExactlyOnceWith(PAID, [], "key-1");
    expect(services?.breachIf).toBeUndefined();
  });

  it("have nowhere to go on a site with no budgets", async () => {
    const services = await servicesOf({});

    expect(services).toHaveProperty("reportUsage");
    for (const name of ["bookOnce", "reserveBudget", "countersNow"])
      expect(services).not.toHaveProperty(name);
  });
});

describe("#633: the undo's events and its record", () => {
  it("no observer listed: the undo runs and is recorded", async () => {
    const ran = await undoneBy(BOOKED, siteOf({ observer: undefined }));

    expect(ran.entry.status).toBe(CompensationEntryStatus.Closed);
    expect(ran.entry.undo).not.toHaveProperty("error");
    expect(ran.entry.undo?.status).toBe(CompensationStatus.Compensated);
  });

  it("an undo that returned: start, the action's start and end with its update, its end", async () => {
    behaviour.run = () => Promise.resolve({ cancelled: true });
    const { seen, observer } = observerOf();

    await undoneBy(BOOKED, siteOf({ observer }));

    expect(seen.map(([name]) => name)).toEqual([
      "onCompensationStart",
      "onActionStart",
      "onActionEnd",
      "onCompensationEnd",
    ]);
    expect(seen[2]?.[1]).toMatchObject({
      name: "cancel-booking-action",
      output: { cancelled: true },
    });
    expect(seen[3]?.[1]).toMatchObject({ status: CompensationStatus.Compensated });
    expect(seen[3]?.[1]).not.toHaveProperty("error");
  });

  it("an undo that threw: no action end, its end Failed with the error, the record Failed", async () => {
    behaviour.run = () => Promise.reject(new Error("desk down"));
    const { seen, observer } = observerOf();

    const ran = await undoneBy(BOOKED, siteOf({ observer }));

    expect(seen.map(([name]) => name)).not.toContain("onActionEnd");
    expect(seen.at(-1)?.[1]).toMatchObject({
      status: CompensationStatus.Failed,
      error: { message: "desk down" },
    });
    expect(ran.entry.undo).toMatchObject({
      status: CompensationStatus.Failed,
      error: { message: "desk down" },
    });
  });

  it("a fenced write of the undo: a hand-over, thrown as it is — never a failed undo", async () => {
    const fenced = fencedRefusalOf({
      scopeKey: scopeKeyOf("acme", "root-1"),
      token: 1,
      observedToken: 2,
    });
    behaviour.run = () => Promise.reject(new Error("driver", { cause: fenced }));
    const { seen, observer } = observerOf();

    await expect(undoneBy(BOOKED, siteOf({ observer }))).rejects.toBe(fenced);
    expect(seen.map(([name]) => name)).not.toContain("onCompensationEnd");
  });
});

describe("#633: the holder's fence before the undo", () => {
  it("past its lease: the lease's loss thrown and recorded as a hand-over at the undo", async () => {
    const run = new AbortController();
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const recordHandOver = vi.fn();
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      recordHandOver,
      enterStep: () => Promise.resolve(() => undefined),
      assertHeld: () => {
        run.abort(lost);
        throw new Error("expired here");
      },
    };

    await expect(
      undoneBy(BOOKED, siteOf({ signal: run.signal, lease: lease as never })),
    ).rejects.toBe(lost);
    expect(recordHandOver).toHaveBeenCalledWith(
      expect.objectContaining({ error: lost, site: HandOverSite.Compensation }),
    );
  });

  it("a fence that throws for another reason: thrown as it is, no hand-over recorded", async () => {
    const recordHandOver = vi.fn();
    const broken = new Error("store unreachable");
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      recordHandOver,
      enterStep: () => Promise.resolve(() => undefined),
      assertHeld: () => {
        throw broken;
      },
    };

    await expect(undoneBy(BOOKED, siteOf({ lease: lease as never }))).rejects.toBe(broken);
    expect(recordHandOver).not.toHaveBeenCalled();
  });
});

describe("#484 s07: the undo entered as a step of its tree's lease", () => {
  it("enters as an undo before its fence is read, and leaves once the undo returned", async () => {
    const seen: string[] = [];
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      enterStep: (options?: { readonly isUndo?: boolean }) => {
        seen.push(`enter ${JSON.stringify(options)}`);
        return Promise.resolve(() => {
          seen.push("leave");
        });
      },
      assertHeld: () => {
        seen.push("fence");
      },
    };
    behaviour.run = () => {
      seen.push("undo");
      return Promise.resolve();
    };

    await undoneBy(BOOKED, siteOf({ lease: lease as never }));

    expect(seen).toEqual(['enter {"isUndo":true}', "fence", "fence", "undo", "leave"]);
  });

  it("leaves when the undo throws", async () => {
    const leave = vi.fn();
    const broken = new Error("fence broken");
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      enterStep: () => Promise.resolve(leave),
      assertHeld: () => {
        throw broken;
      },
    };

    await expect(undoneBy(BOOKED, siteOf({ lease: lease as never }))).rejects.toBe(broken);
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it("a lease taken over while yielded: its loss thrown and recorded as a hand-over, nothing undone", async () => {
    const run = new AbortController();
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const recordHandOver = vi.fn();
    const assertHeld = vi.fn();
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      recordHandOver,
      assertHeld,
      enterStep: () => {
        run.abort(lost);
        return Promise.reject(new Error("taken while yielded"));
      },
    };
    const undo = vi.fn(() => Promise.resolve());
    behaviour.run = undo;

    await expect(
      undoneBy(BOOKED, siteOf({ signal: run.signal, lease: lease as never })),
    ).rejects.toBe(lost);
    expect(recordHandOver).toHaveBeenCalledWith(
      expect.objectContaining({ error: lost, site: HandOverSite.Compensation }),
    );
    expect(assertHeld).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
  });

  it("an entry refused for another reason: thrown as it is, no hand-over recorded", async () => {
    const recordHandOver = vi.fn();
    const broken = new Error("store unreachable");
    const lease = {
      scopeKey: scopeKeyOf("acme", "root-1"),
      recordHandOver,
      assertHeld: vi.fn(),
      enterStep: () => Promise.reject(broken),
    };

    await expect(undoneBy(BOOKED, siteOf({ lease: lease as never }))).rejects.toBe(broken);
    expect(recordHandOver).not.toHaveBeenCalled();
  });
});

describe("#633: the undo's clean-up signal", () => {
  it("the execution cancelled: the undo's signal goes on", async () => {
    const run = new AbortController();
    run.abort(new ExecutionCancelledError({ message: "cancelled" }));

    await undoneBy(BOOKED, siteOf({ signal: run.signal }));

    expect(behaviour.signals.map((signal) => signal.aborted)).toEqual([false]);
  });

  it("its lease lost before the undo: the undo runs on an aborted signal, then hands over", async () => {
    const run = new AbortController();
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    run.abort(lost);

    await expect(undoneBy(BOOKED, siteOf({ signal: run.signal }))).rejects.toBe(lost);
    expect(behaviour.signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("cut by a hold after it paid (#1872): what it spent is given to its caller, the hold rises as it is", async () => {
    const held = damagedCall(new Error("the row is damaged"));
    const instance = {
      execute: () => {
        currentFrame()?.services.reportUsage?.(PAID);
        return Promise.reject(held);
      },
    };
    const cut = vi.fn();

    await expect(undoneOrCut(BOOKED, siteOf({ instance }), NO_ASKS, cut)).rejects.toBe(held);
    expect(cut).toHaveBeenCalledExactlyOnceWith([
      { ...PAID, caller: "action:cancel-booking-action" },
    ]);
  });

  it("returned: its timer ended, and a later loss of the lease no longer reaches its signal", async () => {
    const clock = new RecordingClock();
    const run = new AbortController();

    await undoneBy(BOOKED, siteOf({ signal: run.signal, clock }));
    run.abort(new ExecutionLeaseLostError({ rootExecutionId: "root-1" }));

    expect(clock.signals.every((signal) => signal?.aborted === true)).toBe(true);
    expect(behaviour.signals.map((signal) => signal.aborted)).toEqual([false]);
  });
});

describe("#1462: an undo is bound by its own action's timeout", () => {
  const slow = entryOf("root-1:slow-book-action:1", {
    action: "slow-book-action",
    compensator: "slow-cancel-action",
  });
  const long = entryOf("root-1:long-book-action:1", {
    action: "long-book-action",
    compensator: "long-cancel-action",
  });

  it("an undo that never returns ends at its own 5 s, not at the application's 15 s: failed, its outcome unknown", async () => {
    const clock = new VirtualClock();
    behaviour.run = () => new Promise<unknown>(() => undefined);

    const outcome = undoneBy(slow, siteOf({ clock }));
    await clock.advance(seconds(4));
    await clock.advance(seconds(1));
    const { record } = await outcome;

    expect(record.status).toBe(CompensationStatus.Failed);
    expect(record.error?.name).toBe("StepError.ActionOutcomeUnknown");
    expect(record.error?.message).toContain(
      'Action "slow-cancel-action" ran past its timeout of 5000 ms',
    );
    expect(behaviour.signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("an undo that returns inside its bound is compensated and its signal stays live", async () => {
    const clock = new VirtualClock();
    behaviour.run = async () => {
      await clock.sleep(seconds(4));
    };

    const outcome = undoneBy(slow, siteOf({ clock }));
    await clock.advance(seconds(4));
    const { record } = await outcome;

    expect(record.status).toBe(CompensationStatus.Compensated);
    expect(behaviour.signals.map((signal) => signal.aborted)).toEqual([false]);
  });

  it("an own timeout past compensationTimeout is cut at compensationTimeout: the application's ceiling holds", async () => {
    const clock = new VirtualClock();
    behaviour.run = () => new Promise<unknown>(() => undefined);

    const outcome = undoneBy(long, siteOf({ clock }));
    await clock.advance(seconds(15));
    const { record } = await outcome;

    expect(record.status).toBe(CompensationStatus.Failed);
    expect(record.error?.message).toContain("ran past its timeout of 15000 ms");
  });
});

describe("#1462: an undo whose action has no timeout of its own is bound by compensationTimeout", () => {
  const inheriting = entryOf("root-1:inheriting-book-action:1", {
    action: "inheriting-book-action",
    compensator: "inheriting-cancel-action",
  });

  it("an undo that never returns ends at the application's 15 s, its outcome unknown", async () => {
    const clock = new VirtualClock();
    behaviour.run = () => new Promise<unknown>(() => undefined);

    const outcome = undoneBy(inheriting, siteOf({ clock }));
    await clock.advance(seconds(14));
    await clock.advance(seconds(1));
    const { record } = await outcome;

    expect(record.status).toBe(CompensationStatus.Failed);
    expect(record.error?.name).toBe("StepError.ActionOutcomeUnknown");
    expect(record.error?.message).toContain("ran past its timeout of 15000 ms");
  });
});

describe("#1462: racedWith — an undo against its own timeout", () => {
  it("a timeout that already fired rejects with its reason, whatever the undo does", async () => {
    const expired = new AbortController();
    const reason = new Error("past its bound");
    expired.abort(reason);

    await expect(racedWith(new Promise<never>(() => undefined), expired.signal)).rejects.toBe(
      reason,
    );
  });

  it("an undo that settles first is its own outcome, and a late timeout changes nothing", async () => {
    const expired = new AbortController();

    const outcome = await racedWith(Promise.resolve("refunded"), expired.signal);
    expired.abort(new Error("late"));

    expect(outcome).toBe("refunded");
  });
});

describe("undo: missing input, caught hold, interrupt services, held input, and hidden quoted values", () => {
  it("refuses to run an undo when a required input value is missing", async () => {
    const entry = entryOf("root-1:ref-book-action:1", {
      action: "ref-book-action",
      compensator: "ref-cancel-action",
      input: {},
    });
    const execute = vi.fn(() => Promise.resolve());
    await expect(undoneBy(entry, siteOf({ instance: { execute } }))).rejects.toThrow(/ref/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rethrows a hold that the undo action caught and returned from", async () => {
    const held = damagedCall(new Error("caught hold"));
    const { seen, observer } = observerOf();
    behaviour.run = () => {
      keepStepHold(held);
      return Promise.resolve({ ok: true });
    };
    await expect(undoneBy(BOOKED, siteOf({ observer }))).rejects.toBe(held);
    expect(seen.map(([name]) => name)).toEqual(["onCompensationStart", "onActionStart"]);
  });

  it("wires interruptBound (with interruptTimeout override or fallback, sleep, now), interruptCleanupFailed, and held()", async () => {
    const clock = new RecordingClock();
    const startNow = clock.monotonicNow();
    const cleanupErr = new Error("cleanup failed");
    const onInterruptCleanupError = vi.fn(() => Promise.resolve());
    const seenHeld: unknown[] = [];
    const seenTimeouts: (number | undefined)[] = [];
    const seenNow: (number | undefined)[] = [];
    const sleepSignal = new AbortController().signal;
    const entry = entryOf("root-1:book-action:1", {
      action: "book-action",
      compensator: "cancel-booking-action",
      input: {
        ref: {
          valueId: "v-1",
          slot: "RefDto",
          producer: "book-action",
          value: { ref: "abc" },
          builtFrom: [],
        },
      },
    });
    behaviour.run = async () => {
      const frame = currentFrame();
      if (frame === undefined) throw new Error("expected frame");
      const { services } = frame;
      const bound = services.interruptBound;
      if (bound === undefined) throw new Error("expected interruptBound");
      seenHeld.push(services.held?.());
      seenTimeouts.push(bound.timeout);
      const waiting = bound.sleep(ms(10), sleepSignal);
      await clock.advance(ms(10));
      await waiting;
      seenNow.push(bound.now?.());
      const cleanupFailed = services.interruptCleanupFailed;
      if (cleanupFailed === undefined) throw new Error("expected interruptCleanupFailed");
      await cleanupFailed(InterruptReason.HandedOver, cleanupErr);
    };

    const obs = observerOf().observer;
    const siteWithOverride = {
      ...siteOf({ clock, observer: obs, interruptTimeout: seconds(3) }),
    };
    await undoneBy(
      entry,
      Object.assign(siteWithOverride, {
        observer: Object.assign(obs, { onInterruptCleanupError }),
      }),
    );

    const siteWithFallback = siteOf({ clock, observer: undefined });
    await undoneBy(entry, siteWithFallback);

    expect(seenHeld).toStrictEqual([entry.input, entry.input]);
    expect(seenTimeouts).toStrictEqual([seconds(3), seconds(15)]);
    expect(clock.signals).toContain(sleepSignal);
    expect(seenNow).toStrictEqual([startNow + 10, startNow + 20]);
    expect(onInterruptCleanupError).toHaveBeenCalledTimes(1);
    expect(onInterruptCleanupError).toHaveBeenCalledWith(
      expect.objectContaining({ reason: InterruptReason.HandedOver, error: cleanupErr }),
    );
  });

  it("masks sensitive values from entry.input when quoted in the undo error message", async () => {
    const secret = "4111-SECRET-CARD-9999";
    const entry = entryOf("root-1:book-action:1", {
      action: "book-action",
      compensator: "cancel-booking-action",
      input: {
        card: {
          valueId: "v-card",
          slot: "SecretRefDto",
          producer: "book-action",
          value: { cardNumber: secret },
          builtFrom: [],
        },
      },
    });
    behaviour.run = () => Promise.reject(new Error(`declined card ${secret}`));

    const ran = await undoneBy(entry, siteOf({ dtos: new Map([["SecretRefDto", SecretRefDto]]) }));

    expect(ran.record.status).toBe(CompensationStatus.Failed);
    expect(ran.record.error?.message).not.toContain(secret);
  });
});
