/**
 * #1459 part C (ADR-0041): the run-time guard of the effect statements. An `idempotent` action calls
 * services that say what they do: a write moved out of `runOnce`, an external service inside
 * `runOnce` or `reconcile` or twice in one `send`, a naturally idempotent write outside `fenced`
 * — each is refused before the service runs, naming the action, the port and the service, and the
 * same action declared `at-least-once` passes. The matrix itself is tested on the guard's own
 * functions.
 */
import { describe, expect, it } from "vitest";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Idempotency,
  Injectable,
  OutboundRecovery,
  Reconciliation,
} from "../../src/index.js";
import { Port } from "../../src/components/port.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { hours, seconds } from "../../src/units/index.js";
import { testUnit } from "../../src/testing/index.js";
import {
  assertNoEffectScope,
  guardCall,
  inComponent,
  inEffectScope,
} from "../../src/app/effect-guard.js";

/** What the services were asked, in order: a guarded call that was refused is never in it. */
const calls: string[] = [];

@Port({ effect: "reads" })
abstract class LookupPort {
  abstract find(id: string): string;
}

@Port({ effect: "writes-external" })
abstract class MailPort {
  abstract send(id: string): string;
}

@Injectable({ effect: "writes-external", injectAs: [LookupPort, MailPort] })
class MailDesk implements LookupPort, MailPort {
  find(id: string): string {
    calls.push(`find ${id}`);
    return id;
  }
  send(id: string): string {
    calls.push(`send ${id}`);
    return id;
  }
}

@Injectable({ effect: "writes-db" })
class Ledger {
  write(id: string): string {
    calls.push(`write ${id}`);
    return id;
  }
}

@Injectable({ effect: "writes-idempotent", reason: "an UPSERT by the client's key" })
class Upserter {
  put(id: string): string {
    calls.push(`put ${id}`);
    return id;
  }
}

@Injectable({ effect: "pure" })
class Calculator {
  twice(n: number): number {
    return n * 2;
  }
}

const once = { name: "n", ttl: hours(1) };

/** One action class per way a write goes wrong or right, so a refusal names it. */
@Action({
  timeout: seconds(30),
  name: "bare-write-action",
  description: "x",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, Ledger],
})
class BareWriteAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly ledger: Ledger,
  ) {}
  execute(): string {
    return this.ledger.write("bare");
  }
}

@Action({
  timeout: seconds(30),
  name: "run-once-action",
  description: "x",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, Ledger, Upserter, LookupPort, Calculator],
})
class RunOnceAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly ledger: Ledger,
    readonly upserter: Upserter,
    readonly lookup: LookupPort,
    readonly calculator: Calculator,
  ) {}
  async execute(): Promise<void> {
    this.lookup.find("a");
    this.calculator.twice(2);
    await this.idempotency.runOnce({
      ...once,
      execute: () => {
        this.lookup.find("b");
        this.upserter.put("b");
        return this.ledger.write("b");
      },
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "external-in-run-once-action",
  description: "x",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, MailPort],
})
class ExternalInRunOnceAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly mail: MailPort,
  ) {}
  async execute(): Promise<void> {
    await this.idempotency.runOnce({ ...once, execute: () => this.mail.send("x") });
  }
}

@Action({
  timeout: seconds(30),
  name: "send-twice-action",
  description: "x",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, MailPort],
})
class SendTwiceAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly mail: MailPort,
  ) {}
  async execute(twice: boolean): Promise<void> {
    await this.idempotency.sendOnce({
      name: "m",
      target: "mail",
      operation: "send",
      request: {},
      timeout: seconds(5),
      ttl: hours(1),
      send: () => {
        this.mail.send("1");
        if (twice) this.mail.send("2");
        return {};
      },
      recovery: OutboundRecovery.replayWithin(hours(1)),
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "at-least-once-action",
  description: "x",
  effect: "at-least-once",
  reason: "a duplicate ledger row is acceptable",
  input: { message: WorkflowStartTextDto },
  deps: [Ledger],
})
class AtLeastOnceAction {
  constructor(readonly ledger: Ledger) {}
  execute(): string {
    return this.ledger.write("free");
  }
}

@Action({
  timeout: seconds(30),
  name: "fenced-action",
  description: "x",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, Upserter, Ledger],
})
class FencedAction {
  constructor(
    readonly idempotency: Idempotency,
    readonly upserter: Upserter,
    readonly ledger: Ledger,
  ) {}
  async execute(write: "db" | "put"): Promise<void> {
    await this.idempotency.fenced("p", () =>
      write === "put" ? this.upserter.put("f") : this.ledger.write("f"),
    );
  }
}

/** A unit runner over the services of this file. */
const run = (action: Parameters<typeof testUnit>[0]): ((input: unknown) => Promise<unknown>) =>
  testUnit(action, { services: [Ledger, Upserter, Calculator, MailDesk] }) as (
    input: unknown,
  ) => Promise<unknown>;

const unprotected = async (
  run: () => Promise<unknown>,
): Promise<IdempotencyError.UnprotectedWrite> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof IdempotencyError.UnprotectedWrite) return error;
    throw error;
  }
  throw new Error("the call was not refused");
};

describe("#1459 AC4: an idempotent action is held to its guard, in a unit runner and in production", () => {
  it("(a) a writes-db call outside runOnce is refused before the service runs, naming the action and the service", async () => {
    calls.length = 0;
    const error = await unprotected(() => run(BareWriteAction)({}));

    expect(error).toMatchObject({
      code: "idempotency.unprotected-write",
      component: "bare-write-action",
      service: "Ledger",
      effect: "writes-db",
      scope: "body",
    });
    expect(error.message).toContain("bare-write-action called Ledger (writes-db) in its own body");
    expect(calls).toEqual([]);
  });

  it("the same writes inside runOnce — and a lookup, a pure call and a naturally idempotent write — pass", async () => {
    calls.length = 0;
    await run(RunOnceAction)({});

    expect(calls).toEqual(["find a", "find b", "put b", "write b"]);
  });

  it("(b) a writes-external call inside runOnce is refused, naming the port and the service", async () => {
    const error = await unprotected(() => run(ExternalInRunOnceAction)({}));

    expect(error).toMatchObject({
      component: "external-in-run-once-action",
      port: "MailPort",
      service: "MailDesk",
      effect: "writes-external",
      scope: "run-once",
    });
  });

  it("(b) one external write in send passes, a second in the same send is refused", async () => {
    calls.length = 0;
    await run(SendTwiceAction)(false);
    expect(calls).toEqual(["send 1"]);

    calls.length = 0;
    const error = await unprotected(() => run(SendTwiceAction)(true));
    expect(error.message).toContain("a second external write of one sendOnce");
    expect(calls).toEqual(["send 1"]);
  });

  it("(c) a writes-idempotent call goes inside fenced or runOnce; a writes-db call does not go in fenced", async () => {
    calls.length = 0;
    await run(FencedAction)("put");
    expect(calls).toEqual(["put f"]);

    const error = await unprotected(() => run(FencedAction)("db"));
    expect(error).toMatchObject({ service: "Ledger", effect: "writes-db", scope: "fenced" });
  });

  it("the same action declared at-least-once passes: it is not wrapped", async () => {
    calls.length = 0;
    await run(AtLeastOnceAction)({});

    expect(calls).toEqual(["write free"]);
  });
});

describe("the matrix, on the guard's own functions", () => {
  const call = (effect: Parameters<typeof guardCall>[0]["effect"]) => () => {
    guardCall({ service: "S", effect });
  };
  const inScope = (
    kind: Parameters<typeof inEffectScope>[0],
    effect: Parameters<typeof guardCall>[0]["effect"],
  ) => {
    inComponent("step", "idempotent", () => {
      inEffectScope(kind, "x", call(effect));
    });
  };

  it.each([
    ["run-once", "writes-db", true],
    ["run-once", "writes-idempotent", true],
    ["run-once", "writes-external", false],
    ["send", "writes-external", true],
    ["send", "writes-db", false],
    ["send", "writes-idempotent", false],
    ["reconcile", "reads", true],
    ["reconcile", "writes-idempotent", false],
    ["poll", "reads", true],
    ["poll", "writes-db", false],
    ["is-definite-failure", "pure", true],
    ["is-definite-failure", "reads", false],
    ["fenced", "writes-idempotent", true],
    ["fenced", "writes-db", false],
    ["fenced", "writes-external", false],
  ] as const)("%s permits %s: %s", (kind, effect, permitted) => {
    if (permitted)
      expect(() => {
        inScope(kind, effect);
      }).not.toThrow();
    else
      expect(() => {
        inScope(kind, effect);
      }).toThrow(IdempotencyError.UnprotectedWrite);
  });

  it("the component's own body permits pure and reads only", () => {
    expect(() => {
      inComponent("step", "idempotent", call("reads"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "idempotent", call("pure"));
    }).not.toThrow();
    for (const effect of ["writes-idempotent", "writes-db", "writes-external"] as const)
      expect(() => {
        inComponent("step", "idempotent", call(effect));
      }).toThrow(IdempotencyError.UnprotectedWrite);
  });

  it("outside a component, or in a read-only or at-least-once one, only reconcile, poll and isDefiniteFailure are held", () => {
    expect(call("writes-db")).not.toThrow();
    expect(() => {
      inComponent("step", "at-least-once", call("writes-db"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "read-only", call("writes-db"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "at-least-once", () => {
        inEffectScope("reconcile", "x", call("writes-db"));
      });
    }).toThrow(IdempotencyError.UnprotectedWrite);
  });

  it("a scope closed by its callback's end is no scope; nested Idempotency calls are refused", async () => {
    let leaked: () => void = () => undefined;
    await inComponent("step", "idempotent", async () => {
      await inEffectScope("run-once", "x", () => {
        leaked = call("writes-db");
        return Promise.resolve();
      });
    });
    expect(leaked).not.toBeUndefined();
    inComponent("step", "idempotent", () => {
      expect(() => {
        inEffectScope("send", "x", () => {
          assertNoEffectScope("Idempotency.fenced");
        });
      }).toThrow(IdempotencyError.NestedEffect);
      expect(() => {
        assertNoEffectScope("Idempotency.fenced");
      }).not.toThrow();
    });
  });
});
