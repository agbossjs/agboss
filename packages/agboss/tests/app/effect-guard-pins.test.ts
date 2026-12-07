/**
 * #1459 (ADR-0041): the effect guard pinned cell by cell and message by message — the shard `effect-guard` of
 * `stryker.config.mjs` holds it at 100%. A cell of the matrix that is wrong is an `idempotent` step that repeats a
 * write, or a `read-only` one that writes; a message that is wrong names the wrong step, port or scope.
 */
import { setImmediate as nextTick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Idempotency } from "../../src/app/idempotency.js";
import {
  assertNoEffectScope,
  guarded,
  guardCall,
  inComponent,
  inEffectScope,
  outsideComponent,
  statementOfToken,
  type EffectScopeKind,
  type GuardedEffect,
} from "../../src/app/effect-guard.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { Injectable, McpServer, Tool } from "../../src/components/decorators.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { InjectionToken } from "../../src/components/injection.js";
import { Port } from "../../src/components/port.js";
import type { PortEffectOptions } from "../../src/components/service-effect.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

type Effect = Parameters<typeof guardCall>[0]["effect"];

const EFFECTS: readonly Effect[] = [
  "pure",
  "reads",
  "writes-idempotent",
  "writes-db",
  "writes-external",
];

/** What each scope permits — the table of ADR-0041, written once more, independently of the guard's own. */
const MATRIX: Readonly<Record<EffectScopeKind | "body", readonly Effect[]>> = {
  body: ["pure", "reads"],
  "run-once": ["pure", "reads", "writes-idempotent", "writes-db"],
  send: ["pure", "reads", "writes-external"],
  reconcile: ["pure", "reads"],
  poll: ["pure", "reads"],
  "is-definite-failure": ["pure"],
  fenced: ["pure", "reads", "writes-idempotent"],
};

const KINDS = Object.keys(MATRIX).filter((kind) => kind !== "body") as EffectScopeKind[];

/** The refusal of `effect` where `kind` is, in a component of `declared`: undefined when permitted. */
function refusalOf(
  kind: EffectScopeKind | "body",
  effect: Effect,
  declared: GuardedEffect | "no step" = "idempotent",
  name = "step",
): IdempotencyError.UnprotectedWrite | undefined {
  const work = (): void => {
    const call = (): void => {
      guardCall({ service: "S", effect });
    };
    if (kind === "body") call();
    else inEffectScope(kind, "x", call);
  };
  try {
    if (declared === "no step") work();
    else inComponent(name, declared, work);
  } catch (error) {
    if (error instanceof IdempotencyError.UnprotectedWrite) return error;
    throw error;
  }
  return undefined;
}

describe("every cell of the matrix, scope by effect", () => {
  const cells = (["body", ...KINDS] as const).flatMap((kind) =>
    EFFECTS.map((effect) => [kind, effect] as const),
  );

  it.each(cells)("%s and %s", (kind, effect) => {
    const refused = refusalOf(kind, effect);

    expect(refused === undefined).toBe(MATRIX[kind].includes(effect));
    expect(refused?.scope ?? kind).toBe(kind);
  });

  it.each(["reconcile", "is-definite-failure", "poll"] as const)(
    "%s is held for an at-least-once step, a read-only one and for no step at all",
    (kind) => {
      for (const declared of ["at-least-once", "read-only", "no step"] as const)
        expect(refusalOf(kind, "writes-db", declared)).toBeInstanceOf(
          IdempotencyError.UnprotectedWrite,
        );
      expect(() => {
        inEffectScope(kind, "x", () => {
          guardCall({ service: "S", effect: "writes-db" });
        });
      }).toThrow(IdempotencyError.UnprotectedWrite);
    },
  );

  it.each(["run-once", "send", "fenced"] as const)(
    "%s is not held for an at-least-once step or for no step at all, and refuses writes in a read-only step",
    (kind) => {
      for (const declared of ["at-least-once", "no step"] as const)
        for (const effect of EFFECTS) expect(refusalOf(kind, effect, declared)).toBeUndefined();
      for (const effect of ["pure", "reads"] as const)
        expect(refusalOf(kind, effect, "read-only")).toBeUndefined();
      for (const effect of ["writes-idempotent", "writes-db", "writes-external"] as const)
        expect(refusalOf(kind, effect, "read-only")).toBeInstanceOf(
          IdempotencyError.UnprotectedWrite,
        );
    },
  );

  it("a read-only step permits pure and reads in its body and refuses every write with a read-only hint", () => {
    for (const effect of ["pure", "reads"] as const)
      expect(refusalOf("body", effect, "read-only", "ro-step")).toBeUndefined();
    for (const effect of ["writes-idempotent", "writes-db", "writes-external"] as const) {
      const refused = refusalOf("body", effect, "read-only", "ro-step");
      expect(refused).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
      expect(refused?.message).toBe(
        `ro-step called S (${effect}) in its own body: a read-only step reads only; no write runs in it — the call was refused, nothing was written`,
      );
    }
    expect(refusalOf("is-definite-failure", "pure", "read-only", "ro-step")).toBeUndefined();
    const lookupInDefinite = refusalOf("is-definite-failure", "reads", "read-only", "ro-step");
    expect(lookupInDefinite).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(lookupInDefinite?.message).toContain("a lookup reads only; no write runs in it");
  });

  it("a self-fenced writes-idempotent call is permitted in an idempotent step's body only, and refused in every other scope and in read-only", () => {
    const callSelfFenced = (
      kind: EffectScopeKind | "body",
      declared: GuardedEffect | "no step",
    ): IdempotencyError.UnprotectedWrite | undefined => {
      const invoke = (): void => {
        guardCall(
          asFixture<Parameters<typeof guardCall>[0]>({
            service: "Facade",
            effect: "writes-idempotent",
            selfFenced: true,
          }),
        );
      };
      const work = (): void => {
        if (kind === "body") invoke();
        else inEffectScope(kind, "x", invoke);
      };
      try {
        if (declared === "no step") work();
        else inComponent("step-action", declared, work);
      } catch (error) {
        if (error instanceof IdempotencyError.UnprotectedWrite) return error;
        throw error;
      }
      return undefined;
    };

    expect(callSelfFenced("body", "idempotent")).toBeUndefined();
    expect(callSelfFenced("body", "at-least-once")).toBeUndefined();
    expect(callSelfFenced("body", "no step")).toBeUndefined();
    const roRefusal = callSelfFenced("body", "read-only");
    expect(roRefusal).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(roRefusal?.message).toBe(
      "step-action called Facade (writes-idempotent) in its own body: a read-only step reads only; no write runs in it — the call was refused, nothing was written",
    );
    for (const kind of KINDS) {
      const refused = callSelfFenced(kind, "idempotent");
      expect(refused).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
      expect(refused?.scope).toBe(kind);
      expect(refused?.message).toContain(
        "a self-fenced service fences its own writes through Idempotency and is called in the step's own body",
      );
    }
    for (const kind of ["reconcile", "is-definite-failure", "poll"] as const)
      expect(callSelfFenced(kind, "at-least-once")).toBeInstanceOf(
        IdempotencyError.UnprotectedWrite,
      );
  });
});

describe("a send makes one external write, and counts that and nothing else", () => {
  const inSend = (calls: readonly Effect[]): void => {
    inComponent("step", "idempotent", () => {
      inEffectScope("send", "x", () => {
        for (const effect of calls) guardCall({ service: "S", effect });
      });
    });
  };

  it("a lookup before and after the one external write does not make it a second", () => {
    expect(() => {
      inSend(["reads", "pure", "writes-external", "reads", "pure"]);
    }).not.toThrow();
  });

  it("two external writes are one too many, whatever stands between them", () => {
    expect(() => {
      inSend(["writes-external", "reads", "writes-external"]);
    }).toThrow(/a second external write of one sendOnce/u);
  });

  it("an external write in the body or in a run-once is refused with the guard's own error, not a crash", () => {
    for (const kind of ["body", "run-once"] as const)
      expect(refusalOf(kind, "writes-external")).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
  });

  it("a count is one scope's: the next send starts at none", () => {
    expect(() => {
      inSend(["writes-external"]);
      inSend(["writes-external"]);
    }).not.toThrow();
  });
});

describe("the refusal names the step, the service, the port and the place — and says what to do", () => {
  it("in its own body", () => {
    const error = refusalOf("body", "writes-db", "idempotent", "charge-action");

    expect(error?.message).toBe(
      "charge-action called S (writes-db) in its own body: a write of the application's database goes inside Idempotency.runOnce — the call was refused, nothing was written",
    );
    expect(error).toMatchObject({ component: "charge-action", service: "S", scope: "body" });
  });

  it.each([
    [
      "run-once",
      "writes-external",
      'the execute of runOnce "x"',
      "a call that leaves the system goes inside Idempotency.sendOnce's send, once",
    ],
    [
      "send",
      "writes-db",
      'the send of sendOnce "x"',
      "a write of the application's database goes inside Idempotency.runOnce",
    ],
    [
      "reconcile",
      "writes-idempotent",
      'the reconcile of sendOnce "x"',
      "a naturally idempotent write goes inside Idempotency.fenced or runOnce",
    ],
    [
      "is-definite-failure",
      "reads",
      'the isDefiniteFailure of sendOnce "x"',
      "a lookup reads only; no write runs in it",
    ],
    [
      "poll",
      "writes-external",
      `a channel's poll "x"`,
      "a call that leaves the system goes inside Idempotency.sendOnce's send, once",
    ],
    [
      "fenced",
      "writes-db",
      'Idempotency.fenced "x"',
      "a write of the application's database goes inside Idempotency.runOnce",
    ],
  ] as const)("in %s: %s", (kind, effect, place, hint) => {
    const error = refusalOf(kind, effect, "idempotent", "step-action");

    expect(error?.message).toBe(
      `step-action called S (${effect}) in ${place}: ${hint} — the call was refused, nothing was written`,
    );
    expect(error?.scope).toBe(kind);
    expect(error?.effect).toBe(effect);
    expect(error?.port).toBeUndefined();
  });

  it("with no step running it says 'a step', and the error carries no component", () => {
    let caught: unknown;
    try {
      inEffectScope("reconcile", "x", () => {
        guardCall({ service: "S", effect: "writes-db" });
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect((caught as IdempotencyError.UnprotectedWrite).message).toBe(
      'a step called S (writes-db) in the reconcile of sendOnce "x": a write of the application\'s database goes inside Idempotency.runOnce — the call was refused, nothing was written',
    );
    expect((caught as IdempotencyError.UnprotectedWrite).component).toBeUndefined();
  });

  it("a call through a port names the port and the service", () => {
    let caught: unknown;
    try {
      inComponent("mail-action", "idempotent", () => {
        guardCall({ service: "MailDesk", port: "MailPort", effect: "writes-external" });
      });
    } catch (error) {
      caught = error;
    }

    expect((caught as IdempotencyError.UnprotectedWrite).message).toBe(
      "mail-action called MailPort of MailDesk (writes-external) in its own body: a call that leaves the system goes inside Idempotency.sendOnce's send, once — the call was refused, nothing was written",
    );
    expect(caught).toMatchObject({ port: "MailPort", service: "MailDesk" });
  });

  it("a second external write says so", () => {
    expect(() => {
      inComponent("mail-action", "idempotent", () => {
        inEffectScope("send", "m", () => {
          guardCall({ service: "S", effect: "writes-external" });
          guardCall({ service: "S", effect: "writes-external" });
        });
      });
    }).toThrow(
      'mail-action called S (writes-external) in the send of sendOnce "m", a second external write of one sendOnce: a call that leaves the system goes inside Idempotency.sendOnce\'s send, once — the call was refused, nothing was written',
    );
  });
});

describe("a scope is open for its callback and closed after it", () => {
  it("outsideComponent runs its work with no step and no scope around it, and returns what it returns", () => {
    inComponent("step", "idempotent", () => {
      inEffectScope("send", "x", () => {
        expect(outsideComponent(() => 7)).toBe(7);
        expect(() => {
          outsideComponent(() => {
            guardCall({ service: "S", effect: "writes-db" });
          });
        }).not.toThrow();
        expect(() => {
          outsideComponent(() => {
            assertNoEffectScope("Idempotency.fenced");
          });
        }).not.toThrow();
      });
    });
  });

  it("inComponent returns what its work returns and gives a body started in a body its own scope", () => {
    expect(inComponent("step", "idempotent", () => 5)).toBe(5);
    inComponent("outer", "idempotent", () => {
      inEffectScope("run-once", "x", () => {
        inComponent("inner", "idempotent", () => {
          expect(refusalOf("body", "writes-db", "idempotent", "inner")?.scope).toBe("body");
          expect(() => {
            guardCall({ service: "S", effect: "writes-db" });
          }).toThrow(IdempotencyError.UnprotectedWrite);
        });
      });
    });
  });

  it("inEffectScope returns what its callback returns, a promise too", async () => {
    expect(inEffectScope("run-once", "x", () => 3)).toBe(3);
    await expect(inEffectScope("run-once", "x", () => Promise.resolve(4))).resolves.toBe(4);
  });

  it("an async callback keeps its scope until its promise settles, across an await", async () => {
    await inComponent("step", "idempotent", () =>
      inEffectScope("run-once", "x", async () => {
        await Promise.resolve();
        await nextTick();
        expect(() => {
          guardCall({ service: "S", effect: "writes-db" });
        }).not.toThrow();
      }),
    );
  });

  /** A call made later from inside a callback that has ended: it sees no open scope, only the step's body. */
  async function lateCall(work: (later: () => void) => unknown): Promise<unknown> {
    let outcome: unknown = "never ran";
    await inComponent("step", "idempotent", async () => {
      let resolve: (value: undefined) => void = () => undefined;
      const done = new Promise<undefined>((settle) => {
        resolve = settle;
      });
      const later = (): void => {
        setImmediate(() => {
          try {
            guardCall({ service: "S", effect: "writes-db" });
            outcome = "permitted";
          } catch (error) {
            outcome = error;
          }
          resolve(undefined);
        });
      };
      try {
        await work(later);
      } catch {
        // the callback's own throw is part of the case
      }
      await done;
    });
    return outcome;
  }

  it("a sync callback closes its scope when it returns: a call it left behind is a body call", async () => {
    const outcome = await lateCall((later) => {
      inEffectScope("run-once", "x", () => {
        later();
      });
    });

    expect(outcome).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect((outcome as IdempotencyError.UnprotectedWrite).scope).toBe("body");
  });

  it("a callback that throws closes its scope too, and its error is the caller's", async () => {
    const outcome = await lateCall((later) =>
      inEffectScope("run-once", "x", () => {
        later();
        throw new RangeError("boom");
      }),
    );

    expect(outcome).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(() => {
      inEffectScope("run-once", "x", () => {
        throw new RangeError("boom");
      });
    }).toThrow(RangeError);
  });

  it("an async callback closes its scope when its promise settles, a rejection too", async () => {
    const outcome = await lateCall((later) =>
      inEffectScope("run-once", "x", () => {
        later();
        return Promise.resolve();
      }),
    );
    expect(outcome).toBeInstanceOf(IdempotencyError.UnprotectedWrite);

    const afterRejection = await lateCall((later) =>
      inEffectScope("run-once", "x", () => {
        later();
        return Promise.reject(new RangeError("boom"));
      }),
    );
    expect(afterRejection).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
  });

  it("assertNoEffectScope names the open scope it was called in, whatever kind it is", () => {
    const labels: Record<EffectScopeKind, string> = {
      "run-once": "the execute of runOnce",
      send: "the send of sendOnce",
      reconcile: "the reconcile of sendOnce",
      "is-definite-failure": "the isDefiniteFailure of sendOnce",
      fenced: "Idempotency.fenced",
      poll: "a channel's poll",
    };
    for (const kind of KINDS) {
      let caught: unknown;
      try {
        inEffectScope(kind, "n", () => {
          assertNoEffectScope("Idempotency.runOnce");
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(IdempotencyError.NestedEffect);
      expect((caught as IdempotencyError.NestedEffect).message).toBe(
        `Idempotency.runOnce was called inside ${labels[kind]} "n": an effect is one callback at a time — nothing ran`,
      );
      expect((caught as IdempotencyError.NestedEffect).scope).toBe(kind);
    }
  });
});

@Port({ effect: "writes-db" })
abstract class DbPort {
  abstract save(): string;
}

@Injectable({ effect: "writes-idempotent", reason: "an UPSERT by the client's key" })
class Upserter {
  readonly label = "upserter";
  put(): string {
    return "put";
  }
}

@McpServer({
  name: "notes",
  transport: McpTransport.Http,
  url: "https://notes.example/mcp",
  tools: {},
  effect: "writes-external",
  toolEffects: { search: "reads" },
})
class NotesServer extends McpServerClient<Record<string, never>> {}

@McpServer({
  name: "bare",
  transport: McpTransport.Http,
  url: "https://bare.example/mcp",
  tools: {},
})
class BareServer extends McpServerClient<Record<string, never>> {}

@McpServer({
  name: "reader",
  transport: McpTransport.Http,
  url: "https://reader.example/mcp",
  tools: {},
  effect: "reads",
})
class ReaderServer extends McpServerClient<Record<string, never>> {}

@A2AAgent({ name: "peer", url: "https://peer.example", costPerCall: usd(0.01) })
class PeerAgent extends A2AClient {}

@A2AAgent({
  name: "peer-reads",
  url: "https://peer.example",
  costPerCall: usd(0.01),
  effect: "reads",
})
class ReadingPeerAgent extends A2AClient {}

@Injectable()
class Silent {}

describe("what a token says it does, as the guard reads it", () => {
  it("a port's effect carries the port's name; a service's carries none", () => {
    expect(statementOfToken(DbPort)).toEqual({ effect: "writes-db", label: "DbPort" });
    expect(statementOfToken(Upserter)).toEqual({ effect: "writes-idempotent", label: undefined });
  });

  it("an MCP server or an A2A agent that says nothing writes outside; one that says something is believed", () => {
    expect(statementOfToken(BareServer)).toEqual({ effect: "writes-external", label: undefined });
    expect(statementOfToken(PeerAgent)).toEqual({ effect: "writes-external", label: undefined });
    expect(statementOfToken(ReaderServer)).toEqual({ effect: "reads", label: undefined });
    expect(statementOfToken(ReadingPeerAgent)).toEqual({ effect: "reads", label: undefined });
  });

  it("a service that says nothing is not guarded", () => {
    expect(statementOfToken(Silent)).toBeUndefined();
    expect(
      statementOfToken(
        class Plain {
          readonly kind = "plain";
        },
      ),
    ).toBeUndefined();
  });

  it("a token says what it was declared with, or nothing", () => {
    expect(statementOfToken(new InjectionToken<object>("db", { effect: "writes-db" }))).toEqual({
      effect: "writes-db",
      label: undefined,
    });
    expect(statementOfToken(new InjectionToken<object>("bare"))).toBeUndefined();
    expect(statementOfToken("text" as never)).toBeUndefined();
    expect(statementOfToken({} as never)).toBeUndefined();
  });
});

describe("the proxy a service is handed", () => {
  const caught = (work: () => unknown): unknown => {
    try {
      work();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it("a pure service, a service that says nothing and what is no object are returned as they are", () => {
    const upserter = new Upserter();

    expect(guarded(upserter, Upserter, { effect: "pure", label: undefined })).toBe(upserter);
    expect(guarded(upserter, Upserter, undefined)).toBe(upserter);
    expect(guarded(5, Upserter, { effect: "writes-db", label: undefined })).toBe(5);
    expect(guarded(null, Upserter, { effect: "writes-db", label: undefined })).toBeNull();
    const fn = (): void => undefined;
    expect(guarded(fn, Upserter, { effect: "writes-db", label: undefined })).toBe(fn);
  });

  it("one proxy per instance and port and effect; another port or effect has its own", () => {
    const upserter = new Upserter();
    const first = guarded(upserter, Upserter, { effect: "writes-idempotent", label: undefined });

    expect(first).not.toBe(upserter);
    expect(guarded(upserter, Upserter, { effect: "writes-idempotent", label: undefined })).toBe(
      first,
    );
    expect(guarded(upserter, Upserter, { effect: "writes-idempotent", label: "P" })).not.toBe(
      first,
    );
    expect(guarded(upserter, Upserter, { effect: "writes-db", label: undefined })).not.toBe(first);
    expect(
      guarded(new Upserter(), Upserter, { effect: "writes-idempotent", label: undefined }),
    ).not.toBe(first);
  });

  it("a property that is no function is read through; a method is guarded and then called on the instance", () => {
    const proxy = guarded(new Upserter(), Upserter, {
      effect: "writes-idempotent",
      label: "UpsertPort",
    });

    expect(proxy.label).toBe("upserter");
    expect(proxy.put()).toBe("put");
    const error = caught(() => {
      inComponent("step-action", "idempotent", () => proxy.put());
    });
    expect(error).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect((error as IdempotencyError.UnprotectedWrite).message).toContain(
      "step-action called UpsertPort of Upserter (writes-idempotent) in its own body",
    );
  });

  it("an MCP server's call takes the effect of its tool, else the server's; any other method takes the server's", () => {
    const server = {
      call: (_tool: unknown): string => "called",
      other: (_tool: unknown): string => "other",
    };
    const proxy = guarded(server, NotesServer, { effect: "writes-external", label: undefined });
    const inStep = (work: () => unknown): unknown =>
      caught(() => {
        inComponent("step-action", "idempotent", work);
      });

    // `search` is a read: allowed in the body; `fetch` has no entry: the server's writes-external
    expect(inStep(() => proxy.call("search"))).toBeUndefined();
    expect(inStep(() => proxy.call("fetch"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(inStep(() => proxy.call(7))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(inStep(() => proxy.call(undefined))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    // a tool that is no text but reads as one is no entry of the table
    expect(inStep(() => proxy.call({ toString: () => "search" }))).toBeInstanceOf(
      IdempotencyError.UnprotectedWrite,
    );
    // `other` is no `call`: its argument names no tool
    expect(inStep(() => proxy.other("search"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
  });

  it("a server that lists no toolEffects, and a class that is no MCP server, take the statement's effect", () => {
    const inStep = (work: () => unknown): unknown =>
      caught(() => {
        inComponent("step-action", "idempotent", work);
      });
    const bare = guarded({ call: (_tool: unknown): string => "c" }, BareServer, {
      effect: "writes-external",
      label: undefined,
    });
    const peer = guarded({ call: (_tool: unknown): string => "c" }, PeerAgent, {
      effect: "writes-external",
      label: undefined,
    });
    const plain = guarded(
      { call: (_tool: unknown): string => "c" },
      class Plain {
        readonly kind = "plain";
      },
      {
        effect: "writes-external",
        label: undefined,
      },
    );
    const token = new InjectionToken<object>("db", { effect: "writes-external" });
    const viaToken = guarded({ call: (_tool: unknown): string => "c" }, token, {
      effect: "writes-external",
      label: undefined,
    });
    const reads = guarded({ call: (_tool: unknown): string => "c" }, NotesServer, {
      effect: "reads",
      label: undefined,
    });

    expect(inStep(() => bare.call("search"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(inStep(() => peer.call("search"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(inStep(() => plain.call("search"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(inStep(() => viaToken.call("search"))).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    // a tool's entry replaces the statement's effect, whatever it is: `search` reads in any case
    expect(inStep(() => reads.call("search"))).toBeUndefined();
    // Object.prototype keys like "toString" are never read as toolEffects overrides
    expect(
      caught(() => {
        inComponent("step-action", "idempotent", () => {
          const proxy = guarded({ call: (_tool: unknown): string => "c" }, NotesServer, {
            effect: "writes-external",
            label: undefined,
          });
          proxy.call("toString");
        });
      }),
    ).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(
      caught(() => {
        inComponent("step-action", "read-only", () => {
          reads.call("toString");
        });
      }),
    ).toBeUndefined();
  });

  it("statementOfToken marks selfFenced on @Port({ fenced: true }) and Idempotency-owning @Injectable, and guarded caches by selfFenced", () => {
    @Port(
      asFixture<PortEffectOptions>({
        effect: "writes-idempotent",
        reason: "fenced",
        fenced: true,
      }),
    )
    abstract class SelfFencedPortPin {
      abstract put(): string;
    }

    @Port(asFixture<PortEffectOptions>({ effect: "reads", fenced: true }))
    abstract class BadReadsFencedPortPin {
      abstract get(): string;
    }

    @Port(asFixture<PortEffectOptions>({ effect: "writes-db", fenced: true }))
    abstract class BadDbFencedPortPin {
      abstract save(): string;
    }

    @Injectable({
      deps: [Idempotency],
      effect: "writes-idempotent",
      reason: "fenced",
    })
    class SelfFencedSvcPin {
      put(): string {
        return "ok";
      }
    }

    @Injectable({
      deps: [Idempotency],
      effect: "writes-db",
    })
    class DbWithIdempotencyPin {
      save(): string {
        return "ok";
      }
    }

    @Port({ effect: "writes-idempotent", reason: "leaf upsert" })
    abstract class LeafIdempotentPortPin {
      abstract upsert(): string;
    }

    @Tool({
      name: "pin-tool",
      description: "A tool has component metadata with effect, yet is no service",
      effect: "read-only",
      input: WorkflowStartTextDto,
      output: WorkflowStartTextDto,
    })
    class PinTool {
      execute(input: WorkflowStartTextDto): WorkflowStartTextDto {
        return input;
      }
    }

    expect(statementOfToken(SelfFencedPortPin)).toEqual({
      effect: "writes-idempotent",
      label: "SelfFencedPortPin",
      selfFenced: true,
    });
    expect(statementOfToken(BadReadsFencedPortPin)).toEqual({
      effect: "reads",
      label: "BadReadsFencedPortPin",
    });
    expect(statementOfToken(BadDbFencedPortPin)).toEqual({
      effect: "writes-db",
      label: "BadDbFencedPortPin",
    });
    expect(statementOfToken(SelfFencedSvcPin)).toEqual({
      effect: "writes-idempotent",
      label: undefined,
      selfFenced: true,
    });
    expect(statementOfToken(DbWithIdempotencyPin)).toEqual({
      effect: "writes-db",
      label: undefined,
    });
    expect(statementOfToken(LeafIdempotentPortPin)).toEqual({
      effect: "writes-idempotent",
      label: "LeafIdempotentPortPin",
    });
    expect(statementOfToken(PinTool)).toBeUndefined();

    const instance = new SelfFencedSvcPin();
    const leafProxy = guarded(instance, SelfFencedSvcPin, {
      effect: "writes-idempotent",
      label: "PortA",
    });
    const fencedProxy = guarded(
      instance,
      SelfFencedSvcPin,
      asFixture<Parameters<typeof guarded>[2]>({
        effect: "writes-idempotent",
        label: "PortA",
        selfFenced: true,
      }),
    );
    expect(fencedProxy).not.toBe(leafProxy);
    expect(
      guarded(
        instance,
        SelfFencedSvcPin,
        asFixture<Parameters<typeof guarded>[2]>({
          effect: "writes-idempotent",
          label: "PortA",
          selfFenced: true,
        }),
      ),
    ).toBe(fencedProxy);
    expect(inComponent("step-action", "idempotent", () => fencedProxy.put())).toBe("ok");
    expect(() => inComponent("step-action", "idempotent", () => leafProxy.put())).toThrow(
      IdempotencyError.UnprotectedWrite,
    );
  });
});
