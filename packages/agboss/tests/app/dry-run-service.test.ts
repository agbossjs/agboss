/**
 * #1620 AC1, AC2 — a writing service in a dry run is never called: an MCP tool or an A2A agent a caller
 * mocked answers with the mock (keyed `<server>__<tool>`, `<agent>.<operation>` or `<agent>`), every other write unwinds
 * the step or fails under `onUnstubbedWrite: "fail"`; an MCP facade needs a mock; a writing peer that reaches the wire
 * is refused; a project service that says nothing of its effect is refused.
 */
import { describe, expect, it, vi } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { liveSeam, refuseSeam } from "../../src/app/dry-run-registry.js";
import {
  DryRunInterceptedSignal,
  DryRunScope,
  inDryRun,
  resolvedDryRun,
} from "../../src/app/dry-run-scope.js";
import {
  dryRunMcp,
  dryRunWrite,
  refuseUndeclaredServices,
  refusedUnderDryRun,
  refuseWritingPeer,
} from "../../src/app/dry-run-service.js";
import { McpServer, Injectable } from "../../src/components/decorators.js";
import { InjectionToken, type Class } from "../../src/components/injection.js";
import { recordComponent } from "../../src/components/metadata.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { usd } from "../../src/units/index.js";
import { inStep } from "../helpers/in-step.js";

@McpServer({
  name: "notes",
  transport: McpTransport.Http,
  url: "https://n.example/mcp",
  tools: {},
  effect: "writes-external",
})
class NotesServer extends McpServerClient<Record<string, never>> {}

@A2AAgent({ name: "peer", url: "https://peer.example", costPerCall: usd(0.01) })
class PeerAgent extends A2AClient {}

@A2AAgent({
  name: "reader-peer",
  url: "https://peer.example",
  costPerCall: usd(0.01),
  effect: "reads",
})
class ReaderPeer extends A2AClient {}

@Injectable({ effect: "reads" })
class Declared {
  look(): string {
    return "seen";
  }
}

@Injectable()
class Undeclared {
  poke(): string {
    return "poked";
  }
}

const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));
const write = (call: Partial<Parameters<typeof dryRunWrite>[0]>) => ({
  service: "Svc",
  port: undefined,
  effect: "writes-external" as const,
  ...call,
});

describe("#1620 a writing service call in a dry run", () => {
  it("AC1: outside a dry run, and for a read, nothing is answered", () => {
    expect(dryRunWrite(write({}), NotesServer, "call", ["x"])).toBeUndefined();
    expect(
      inDryRun(scope(), () => dryRunWrite(write({ effect: "reads" }), NotesServer, "call", ["x"])),
    ).toBeUndefined();
  });

  it("AC2: an MCP write is answered by the mock of `<server>__<tool>` and listed", async () => {
    const run = scope({ mocks: { mcp: { notes__put: (given: unknown) => ({ got: given }) } } });

    const answer = await inDryRun(run, () =>
      inStep(() =>
        dryRunWrite(write({ service: "NotesServer" }), NotesServer, "call", ["put", { id: 1 }]),
      ),
    );

    expect(answer).toEqual({ got: ["put", { id: 1 }] });
    expect((await run.report()).effects).toEqual([
      expect.objectContaining({
        kind: "mcp",
        component: "agent",
        seamName: "notes__put",
        declaredEffect: "writes-external",
        resolution: "mock",
        input: ["put", { id: 1 }],
        simulatedOutput: { got: ["put", { id: 1 }] },
      }),
    ]);
  });

  it("AC2: an A2A write is answered by `<agent>.<operation>` first, then by `<agent>`", async () => {
    const specific = scope({ mocks: { a2a: { "peer.execute": "op", peer: "agent" } } });
    const general = scope({ mocks: { a2a: { peer: "agent" } } });
    const other = scope({ mocks: { mcp: { peer: "wrong table" } } });

    const call = (run: DryRunScope) =>
      inDryRun(run, () => inStep(() => dryRunWrite(write({}), PeerAgent, "execute", [{}])));

    expect(await call(specific)).toBe("op");
    expect(await call(general)).toBe("agent");
    await expect(call(other)).rejects.toBeInstanceOf(DryRunInterceptedSignal);
    expect((await specific.report()).effects[0]).toMatchObject({
      kind: "a2a",
      seamName: "peer.execute",
    });
    expect((await general.report()).effects[0]).toMatchObject({ kind: "a2a", seamName: "peer" });
  });

  it("AC2: a write nobody mocked unwinds the step with an entry of its service, never calls it", async () => {
    const run = scope();

    const signal = await inDryRun(run, () =>
      inStep(() => dryRunWrite(write({ service: "Mailer", port: "Outbox" }), Declared, "send", [])),
    ).catch((error: unknown) => error);

    expect(signal).toBeInstanceOf(DryRunInterceptedSignal);
    expect((signal as DryRunInterceptedSignal).entry).toMatchObject({
      kind: "tool",
      component: "agent",
      seamName: "Outbox",
      declaredEffect: "writes-external",
      resolution: "schema-synthesized",
    });
    expect(
      (
        (await inDryRun(scope(), () =>
          inStep(() => dryRunWrite(write({ service: "Mailer" }), Declared, "send", [])).catch(
            (error: unknown) => error,
          ),
        )) as DryRunInterceptedSignal
      ).entry.seamName,
    ).toBe("Mailer");
  });

  it("AC2: under fail a write nobody mocked is SimulationError.UnstubbedWrite, and an MCP one keeps its tool in the message", async () => {
    const failing = () => scope({ onUnstubbedWrite: "fail" });

    const error = await inDryRun(failing(), () =>
      inStep(() => dryRunWrite(write({}), NotesServer, "call", ["put"])),
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(SimulationError.UnstubbedWrite);
    expect(error).toMatchObject({
      seamKind: "mcp",
      seamName: "notes__put",
      declaredEffect: "writes-external",
    });
  });

  it("AC2: the throw is synchronous at the call, not a rejected promise", () => {
    expect(() =>
      inDryRun(scope(), () => {
        void inStep(() => undefined);
        return dryRunWrite(write({}), Declared, "send", []);
      }),
    ).toThrow();
  });
});

describe("#1620 an MCP facade, a peer's wire and an undeclared service", () => {
  it("AC1: a facade call outside a dry run is no business of it", async () => {
    expect(await dryRunMcp("srv__t", {})).toBeUndefined();
  });

  it("AC1: a facade call with no mock is refused naming the seam; with a mock it is answered and listed", async () => {
    await expect(inDryRun(scope(), () => dryRunMcp("srv__t", {}))).rejects.toMatchObject({
      seam: "mcp.call",
    });
    const run = scope({ mocks: { mcp: { srv__t: (given: unknown) => ({ got: given }) } } });

    const answer = await inDryRun(run, () => inStep(() => dryRunMcp("srv__t", { a: 1 })));

    expect(answer).toEqual({ value: { got: { a: 1 } } });
    expect((await run.report()).effects).toEqual([
      expect.objectContaining({
        kind: "mcp",
        component: "agent",
        seamName: "srv__t",
        resolution: "mock",
        input: { a: 1 },
        simulatedOutput: { got: { a: 1 } },
      }),
    ]);
  });

  it("AC1: a writing peer reaching the wire is refused; a reading one, and any call outside a dry run, go on", () => {
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new PeerAgent());
      });
    }).toThrow(SimulationError.Refused);
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer({});
      });
    }).toThrow(SimulationError.Refused);
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new ReaderPeer());
      });
    }).not.toThrow();
    expect(() => {
      refuseWritingPeer(new PeerAgent());
    }).not.toThrow();
  });

  it("AC1: the refusal names the seam", () => {
    expect(() => {
      inDryRun(scope(), () => {
        liveSeam("service.write");
      });
    }).toThrow(
      'dry run: service.write is not answered by a dry run yet — the run is refused, nothing was called or written; answer the step with mocks.tools["<step>"] / mocks.actions["<step>"], or give it a simulate()',
    );
  });
});

describe("#1620 refusals name their seam, and what is no project service goes by", () => {
  it("AC1: the peer's refusal names its seam", () => {
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new PeerAgent());
      });
    }).toThrow(expect.objectContaining({ seam: "service.write" }));
  });
});

class Step {
  readonly label = "step";
}

describe("#1620 AC1 a step that reaches a service saying nothing of its effect", () => {
  /** A class that lists `deps`, as a decorator records them. */
  const listing = (...deps: unknown[]): Class => {
    const made = class {
      readonly label = "listing";
    };
    recordComponent(made, { kind: "injectable", meta: { deps: deps as never, effect: "reads" } });
    return made;
  };

  it("AC1: it is refused, naming the seam, whether the service is a dep or a dep of a dep", () => {
    for (const component of [listing(Undeclared), listing(listing(listing(Undeclared)))])
      expect(() => {
        refuseUndeclaredServices(component);
      }).toThrow(expect.objectContaining({ seam: "service.undeclared" }));
  });

  it("AC1: a declared service, an unsourced one, a token and no deps pass; so does a loop of deps", () => {
    class Unsourced {
      readonly label = "unsourced";
    }
    recordComponent(Unsourced, { kind: "injectable", meta: { deps: [] } });
    const a = listing();
    const b = listing(a);
    recordComponent(a, { kind: "injectable", meta: { deps: [b], effect: "reads" } });

    for (const component of [
      listing(Declared),
      listing(Unsourced),
      listing(new InjectionToken<object>("t")),
      listing(),
      a,
      Step,
    ])
      expect(() => {
        refuseUndeclaredServices(component);
      }).not.toThrow();
  });

  it("AC1: the answer is the same the second time, and a dep seen twice is one dep", () => {
    const shared = listing(Declared);
    const component = listing(shared, shared, Undeclared);

    for (let again = 0; again < 2; again += 1)
      expect(() => {
        refuseUndeclaredServices(component);
      }).toThrow(SimulationError.Refused);
  });
});

describe("#1620 AC1 the backstop: an undeclared service refuses its calls in a dry run", () => {
  class Base {
    inherited(): string {
      return "inherited";
    }
  }

  @Injectable()
  class Wide extends Base {
    readonly value = 7;
    readonly arrow = (): string => "arrow";
    calls = 0;

    get computed(): number {
      return 41 + 0;
    }

    poke(): string {
      this.calls += 1;
      return `poked ${String(this.calls)}`;
    }
  }

  const inRun = <T>(work: () => T): T => inDryRun(scope(), work);

  it("AC1: it is the instance itself, whose methods each refuse in a dry run and run as before outside one", () => {
    const wide = new Wide();
    const given = refusedUnderDryRun(wide);

    expect(given).toBe(wide);
    for (const call of [() => given.poke(), () => given.inherited(), () => given.arrow()])
      expect(() => inRun(call)).toThrow(expect.objectContaining({ seam: "service.undeclared" }));
    expect(given.calls).toBe(0);
    expect([given.poke(), given.inherited(), given.arrow()]).toEqual([
      "poked 1",
      "inherited",
      "arrow",
    ]);
    expect(given.poke()).toBe("poked 2");
  });

  it("AC1: what is no method is untouched: a value, a getter, the constructor, the keys", () => {
    const given = refusedUnderDryRun(new Wide());

    expect(inRun(() => [given.value, given.computed, given.constructor === Wide])).toEqual([
      7,
      41,
      true,
    ]);
    expect(Object.keys(given).sort()).toEqual(["arrow", "calls", "value"]);
  });

  it("AC1: given out twice it is the same service: one stand-in per method; Object's own methods are left alone", () => {
    const wide = new Wide();
    refusedUnderDryRun(wide);
    const standIn = Reflect.get(wide, "poke");

    refusedUnderDryRun(refusedUnderDryRun(wide));

    expect(Reflect.get(wide, "poke")).toBe(standIn);
    expect(Reflect.get(wide, Symbol.for("agboss.dryRun.refusing"))).toBe(true);
    expect(Object.hasOwn(wide, "toString")).toBe(false);
    expect(Object.hasOwn(wide, "hasOwnProperty")).toBe(false);
    expect(wide.poke()).toBe("poked 1");
    expect(wide.calls).toBe(1);
  });

  it("AC1: a method is read from its class at each use: a spy on the prototype is honoured, a method set on the instance wins, deleting it gives the class's back", () => {
    const wide = new Wide();
    refusedUnderDryRun(wide);
    const spy = vi.spyOn(Wide.prototype, "poke").mockReturnValue("spied");

    expect(wide.poke()).toBe("spied");
    spy.mockRestore();
    expect(Reflect.set(wide, "poke", () => "again")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(wide, "poke")).toMatchObject({
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(wide.poke()).toBe("again");
    expect(Reflect.deleteProperty(wide, "poke")).toBe(true);
    expect(Reflect.deleteProperty(wide, "arrow")).toBe(true);
    expect(wide.poke()).toBe("poked 1");
    expect(Object.keys(wide)).not.toContain("poke");
  });

  it("AC1: a frozen service is refused in a dry run with the typed refusal, never a TypeError, and works outside one", () => {
    @Injectable()
    class Still {
      readonly arrow = (): string => "arrow";
      readonly #secret = "read";

      read(): string {
        return this.#secret;
      }
    }
    const given = refusedUnderDryRun(Object.freeze(new Still()));

    expect(given.read()).toBe("read");
    expect(given.arrow()).toBe("arrow");
    expect(given.constructor).toBe(Still);
    expect(() => inDryRun(scope(), () => given.read())).toThrow(
      expect.objectContaining({ seam: "service.undeclared" }),
    );
    expect(() => inDryRun(scope(), () => given.arrow())).toThrow(
      expect.objectContaining({ seam: "service.undeclared" }),
    );
    expect(refusedUnderDryRun(given)).toBe(given);
    expect(given.read()).toBe("read");
  });

  it("AC1: a test double on a service is left as it is: it keeps its state and is not refused", () => {
    const wide = new Wide();
    const double = vi.fn(() => "double");
    Object.defineProperty(wide, "poke", { value: double, writable: true, configurable: true });

    refusedUnderDryRun(wide);

    expect(Reflect.get(wide, "poke")).toBe(double);
    expect(inRun(() => wide.poke())).toBe("double");
    expect(double.mock.calls).toHaveLength(1);
    expect(() => inRun(() => wide.inherited())).toThrow(SimulationError.Refused);
  });

  it("AC1: a service whose prototypes end in no Object is wrapped like the rest", () => {
    @Injectable()
    class Orphan {
      poke(): string {
        return "orphan";
      }
    }
    Object.setPrototypeOf(Orphan.prototype, null);
    const orphan = new Orphan();

    expect(refusedUnderDryRun(orphan)).toBe(orphan);
    expect(() => inRun(() => orphan.poke())).toThrow(SimulationError.Refused);
    expect(orphan.poke()).toBe("orphan");
  });

  it("AC1: a declared service, an unsourced one, an instance of no component and a non-object are given as they are", () => {
    class Unsourced {
      poke(): string {
        return "p";
      }
    }
    recordComponent(Unsourced, { kind: "injectable", meta: { deps: [] } });
    const declared = new Declared();
    const unsourced = new Unsourced();
    const map = new Map();
    const before = [
      Object.hasOwn(declared, "look"),
      Object.hasOwn(unsourced, "poke"),
      Object.hasOwn(map, "get"),
    ];

    for (const value of [declared, unsourced, map]) expect(refusedUnderDryRun(value)).toBe(value);
    expect(refusedUnderDryRun(5)).toBe(5);
    expect(refusedUnderDryRun(null)).toBeNull();
    expect([
      Object.hasOwn(declared, "look"),
      Object.hasOwn(unsourced, "poke"),
      Object.hasOwn(map, "get"),
    ]).toEqual(before);
    expect(before).toEqual([false, false, false]);
    expect(inRun(() => declared.look())).toBe("seen");
  });
});

describe("#1620 AC2 the refusals of the services name what to add", () => {
  it("AC2: a facade with no mock names the key of its mock", async () => {
    await expect(inDryRun(scope(), () => dryRunMcp("notes__put", {}))).rejects.toThrow(
      'the run is refused, nothing was called or written; answer it with mocks.mcp["notes__put"]',
    );
  });

  it("AC2: a writing peer on the wire names the mock of its agent", () => {
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new PeerAgent());
      });
    }).toThrow('answer it with mocks.a2a["peer"]');
  });

  it("AC2: an undeclared service is named, with how to declare it, by the step check and by the backstop", () => {
    const wanted =
      'Undeclared says nothing of its effect: declare it, @Injectable({ effect: "reads" | "writes-db" | "writes-external" | "writes-idempotent" })';
    const reaching = class {
      readonly label = "reaching";
    };
    recordComponent(reaching, {
      kind: "injectable",
      meta: { deps: [Undeclared], effect: "reads" },
    });
    const given = refusedUnderDryRun(new Undeclared());

    expect(() => {
      refuseUndeclaredServices(reaching);
    }).toThrow(wanted);
    expect(() => {
      inDryRun(scope(), () => given.poke());
    }).toThrow(wanted);
  });

  it("AC2: the other seams say what there is to do", () => {
    for (const [seam, advice] of [
      [
        "channel.poll",
        "nothing to add: a pause of a dry run waits in memory, its channel is never polled",
      ],
      [
        "channel.notice",
        "nothing to add: a pause of a dry run waits in memory, its channel is never told",
      ],
    ] as const)
      expect(() => {
        inDryRun(scope(), () => {
          liveSeam(seam);
        });
      }).toThrow(advice);
    expect(() => {
      inDryRun(scope(), () => {
        liveSeam("rag.write", "do this");
      });
    }).toThrow("nothing was called or written; do this");
  });
});

describe("#1620 AC2 a refusal's advice: the seam's own, else the usual, else none", () => {
  const message = (seam: Parameters<typeof refuseSeam>[0], advice?: string): string => {
    try {
      refuseSeam(seam, advice);
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  const REFUSED = "the run is refused, nothing was called or written";

  it("AC2: a seam with no usual advice ends at 'written'; given advice follows a semicolon", () => {
    expect(message("tool")).toBe(`dry run: tool is not answered by a dry run yet — ${REFUSED}`);
    expect(message("tool", "do this")).toBe(
      `dry run: tool is not answered by a dry run yet — ${REFUSED}; do this`,
    );
  });

  it("AC2: the usual advice of the seams that have one", () => {
    expect(message("mcp.call")).toBe(
      `dry run: mcp.call is not answered by a dry run yet — ${REFUSED}; answer it with mocks.mcp["<server>__<tool>"]`,
    );
    expect(message("service.undeclared")).toBe(
      `dry run: service.undeclared is not answered by a dry run yet — ${REFUSED}; declare the service's effect: @Injectable({ effect: "reads" | "writes-db" | "writes-external" | "writes-idempotent" })`,
    );
  });
});
