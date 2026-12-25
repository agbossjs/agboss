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
  provide,
  Reconciliation,
} from "../../src/index.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { Port } from "../../src/components/port.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { hours, seconds } from "../../src/units/index.js";
import { testUnit } from "../../src/testing/index.js";
import { errorOfClass } from "../../src/app/handed-over-error.js";
import { asFixture } from "../helpers/as-fixture.js";
import { callAll } from "../../src/core/observer-call.js";
import type { ExecutionObserver } from "../../src/core/observer-hooks.js";
import type { IdempotencyRunEvent } from "../../src/flow/observers/audit-log.js";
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
    // the first write went out, so the call's outcome is unknown (#1843): the refusal is its cause
    const error = await unprotected(() =>
      run(SendTwiceAction)(true).catch((held: unknown) => {
        const refusal = errorOfClass(held, IdempotencyError.UnprotectedWrite);
        throw refusal ?? held;
      }),
    );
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

  it("outside a component or in an at-least-once one, only reconcile, poll and isDefiniteFailure are held; read-only is held like idempotent", () => {
    expect(call("writes-db")).not.toThrow();
    expect(() => {
      inComponent("step", "at-least-once", call("writes-db"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "read-only", call("reads"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "read-only", call("pure"));
    }).not.toThrow();
    expect(() => {
      inComponent("step", "read-only", call("writes-db"));
    }).toThrow(IdempotencyError.UnprotectedWrite);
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

@Port({
  effect: "writes-idempotent",
  reason: "fences writes through Idempotency",
  fenced: true,
})
abstract class FencedChargePort {
  abstract charge(id: string): Promise<string>;
}

@Injectable({
  injectAs: [FencedChargePort],
  deps: [Idempotency, MailPort],
  effect: "writes-idempotent",
  reason: "fences charges through Idempotency.sendOnce",
})
class StripeGatewayFacade implements FencedChargePort {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly mail: MailPort,
  ) {}

  async charge(id: string): Promise<string> {
    const out = await this.idempotency.sendOnce({
      name: "charge",
      target: "stripe",
      operation: "charge",
      request: { id },
      timeout: seconds(5),
      ttl: hours(1),
      send: () => this.mail.send(id),
      recovery: OutboundRecovery.replayWithin(hours(1)),
    });
    return out.result;
  }
}

@Injectable({
  deps: [Idempotency, Ledger],
  effect: "writes-idempotent",
  reason: "claims to fence writes through Idempotency.runOnce",
})
class BrokenSelfFencedFacade {
  constructor(
    readonly idempotency: Idempotency,
    private readonly ledger: Ledger,
  ) {}

  writeUnfenced(id: string): string {
    return this.ledger.write(id);
  }
}

@Action({
  timeout: seconds(30),
  name: "facade-charge-action",
  description: "Calls a self-fenced port in its body",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [FencedChargePort],
})
class FacadeChargeAction {
  constructor(private readonly gateway: FencedChargePort) {}
  async execute(): Promise<string> {
    return await this.gateway.charge("ord-1");
  }
}

@Action({
  timeout: seconds(30),
  name: "facade-in-fenced-action",
  description: "Wraps a self-fenced port in Idempotency.fenced",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, FencedChargePort],
})
class FacadeInFencedAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly gateway: FencedChargePort,
  ) {}
  async execute(): Promise<string> {
    return await this.idempotency.fenced("outer", () => this.gateway.charge("ord-2"));
  }
}

@Action({
  timeout: seconds(30),
  name: "broken-facade-action",
  description: "Calls a self-fenced facade whose own method writes outside runOnce",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [BrokenSelfFencedFacade],
})
class BrokenFacadeAction {
  constructor(private readonly facade: BrokenSelfFencedFacade) {}
  execute(): string {
    return this.facade.writeUnfenced("bad");
  }
}

const mixedMcpTools = {
  read_note: { input: WorkflowStartTextDto, output: WorkflowStartTextDto },
  delete_note: { input: WorkflowStartTextDto, output: WorkflowStartTextDto },
};

@McpServer({
  name: "unit-notes",
  transport: McpTransport.Http,
  url: "https://notes.example/mcp",
  tools: mixedMcpTools,
  toolEffects: { read_note: "reads" },
})
class UnitNotesServer extends McpServerClient<typeof mixedMcpTools> {}

const pickNoteTool = (write: boolean): "read_note" | "delete_note" =>
  write ? "delete_note" : "read_note";

@Action({
  timeout: seconds(30),
  name: "computed-mcp-read-action",
  description: "Calls an MCP tool on a mixed server by computed name",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  deps: [UnitNotesServer],
})
class ComputedMcpReadAction {
  constructor(private readonly notes: UnitNotesServer) {}
  async execute(write: boolean): Promise<WorkflowStartTextDto> {
    const toolName = pickNoteTool(write);
    return await this.notes.call(toolName, { text: "1" });
  }
}

describe("#1459 Decision 146: self-fenced facades and runtime read-only MCP insurance", () => {
  it("a self-fenced service or fenced port runs in the step's body and opens sendOnce inside without NestedEffect, and is refused inside fenced", async () => {
    calls.length = 0;
    const runner = testUnit(FacadeChargeAction, {
      services: [StripeGatewayFacade, MailDesk],
    });
    const out = await runner({});
    expect(out.output).toBe("ord-1");
    expect(calls).toEqual(["send ord-1"]);

    calls.length = 0;
    const nested = testUnit(FacadeInFencedAction, {
      services: [StripeGatewayFacade, MailDesk],
    });
    const error = await unprotected(() => nested({}));
    expect(error).toMatchObject({
      component: "facade-in-fenced-action",
      port: "FencedChargePort",
      service: "StripeGatewayFacade",
      effect: "writes-idempotent",
      scope: "fenced",
    });
    expect(calls).toEqual([]);
  });

  it("attack: a self-fenced facade whose own method writes outside runOnce is refused before the underlying service runs", async () => {
    calls.length = 0;
    const runner = testUnit(BrokenFacadeAction, {
      services: [BrokenSelfFencedFacade, Ledger],
    });
    const error = await unprotected(() => runner({}));
    expect(error).toMatchObject({
      component: "broken-facade-action",
      service: "Ledger",
      effect: "writes-db",
      scope: "body",
    });
    expect(calls).toEqual([]);
  });

  it("attack: a read-only step calling a writing MCP tool by a computed name is refused at runtime before the server runs", async () => {
    const mcpCalls: string[] = [];
    const fakeNotes = asFixture<UnitNotesServer>(
      Object.assign(Object.create(UnitNotesServer.prototype) as object, {
        call: (tool: string, args: { readonly text: string }) => {
          mcpCalls.push(`${tool} ${args.text}`);
          return Promise.resolve({ text: `${tool}:${args.text}` });
        },
      }),
    );
    const runner = testUnit(ComputedMcpReadAction, {
      services: [provide(UnitNotesServer, fakeNotes)],
    });

    const readOut = await runner(false);
    expect(readOut.output).toEqual({ text: "read_note:1" });
    expect(mcpCalls).toEqual(["read_note 1"]);

    mcpCalls.length = 0;
    const error = await unprotected(() => runner(true));
    expect(error).toMatchObject({
      component: "computed-mcp-read-action",
      service: "UnitNotesServer",
      effect: "writes-external",
      scope: "body",
    });
    expect(mcpCalls).toEqual([]);
  });

  it("Reconciliation stays imported and usable", () => {
    expect(Reconciliation.notExecuted()).toBeDefined();
  });
});

describe("#1459 Decision 148: an observer is outside the step's effect scope", () => {
  const failures: string[] = [];
  const hit = (effect: Parameters<typeof guardCall>[0]["effect"]) => (): void => {
    guardCall({ service: "ObserverSink", effect });
  };
  const writer: ExecutionObserver = {
    onIdempotencyRun: () => {
      hit("writes-db")();
      hit("writes-external")();
    },
  };
  const raise = (): Promise<void> =>
    callAll(
      [writer],
      "onIdempotencyRun",
      {},
      (o) => o.onIdempotencyRun?.(asFixture<IdempotencyRunEvent>({})),
      (name, _hook, error) => failures.push(`${name}: ${String(error)}`),
    );

  it.each(["body", "run-once", "send", "reconcile"] as const)(
    "an observer writing through a writes-db and a writes-external service succeeds from the %s of an idempotent step",
    async (where) => {
      failures.length = 0;
      await inComponent("step", "idempotent", () =>
        where === "body" ? raise() : inEffectScope(where, "x", raise),
      );

      expect(failures).toEqual([]);
    },
  );

  it("the step's externalWrites does not change: its own second external write in send is still the only one refused", async () => {
    failures.length = 0;
    await inComponent("step", "idempotent", () =>
      inEffectScope("send", "x", async () => {
        hit("writes-external")();
        await raise();
        expect(hit("writes-external")).toThrow(IdempotencyError.UnprotectedWrite);
      }),
    );

    expect(failures).toEqual([]);
  });

  it("the step's own scope is intact after the observer ran", async () => {
    await inComponent("step", "idempotent", async () => {
      await raise();
      expect(hit("writes-db")).toThrow(IdempotencyError.UnprotectedWrite);
    });
  });

  it("an observer failure stays a non-fatal observer failure, and the next observer still runs", async () => {
    const seen: string[] = [];
    const boom: ExecutionObserver = {
      onIdempotencyRun: () => {
        throw new Error("sink down");
      },
    };
    const next: ExecutionObserver = { onIdempotencyRun: () => void seen.push("next") };
    failures.length = 0;
    await inComponent("step", "idempotent", () =>
      callAll(
        [boom, next],
        "onIdempotencyRun",
        {},
        (o) => o.onIdempotencyRun?.(asFixture<IdempotencyRunEvent>({})),
        (name, hook, error) => failures.push(`${name} ${hook} ${String(error)}`),
      ),
    );

    expect(failures).toEqual(["Object onIdempotencyRun Error: sink down"]);
    expect(seen).toEqual(["next"]);
  });
});
