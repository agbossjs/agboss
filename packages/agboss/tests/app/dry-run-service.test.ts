/**
 * #1620 AC1, AC2 — a writing service in a dry run is never called: an MCP tool or an A2A agent a caller
 * mocked answers with the mock (keyed `<server>__<tool>`, `<agent>.<operation>` or `<agent>`), every other write unwinds
 * the step or fails under `onUnstubbedWrite: "fail"`; an MCP facade needs a mock; a writing peer that reaches the wire
 * is refused; a project service that says nothing of its effect is refused.
 */
import { describe, expect, it, vi } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { liveSeam } from "../../src/app/dry-run-registry.js";
import {
  DryRunInterceptedSignal,
  DryRunScope,
  inDryRun,
  resolvedDryRun,
} from "../../src/app/dry-run-scope.js";
import {
  dryRunMcp,
  dryRunWrite,
  refusedUnderDryRun,
  refuseWritingPeer,
} from "../../src/app/dry-run-service.js";
import { McpServer, Injectable } from "../../src/components/decorators.js";
import { InjectionToken } from "../../src/components/injection.js";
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
      "dry run: service.write is not answered by a dry run yet — the run is refused, nothing was called or written",
    );
  });

  it("AC1: an undeclared project service is refused at every call in a dry run, and works outside one", () => {
    const given = refusedUnderDryRun(new Undeclared(), Undeclared);
    const poke = vi.spyOn(Undeclared.prototype, "poke");

    expect(given.poke()).toBe("poked");
    expect(() => inDryRun(scope(), () => given.poke())).toThrow(SimulationError.Refused);
    expect(poke).toHaveBeenCalledTimes(1);
    poke.mockRestore();
  });

  it("AC1: a declared service, a framework service, a value and an instance of no component are as they are", () => {
    const declared = new Declared();
    const plain = { look: () => 1 };

    expect(refusedUnderDryRun(declared, Declared)).toBe(declared);
    expect(refusedUnderDryRun(plain, Object)).toBe(plain);
    expect(refusedUnderDryRun(plain, "token" as never)).toBe(plain);
    expect(refusedUnderDryRun(5, Undeclared)).toBe(5);
    expect(refusedUnderDryRun(null, Undeclared)).toBeNull();
    const own = refusedUnderDryRun(Object.assign(new Undeclared(), { flag: 7 }), Undeclared);
    expect(inDryRun(scope(), () => own.flag)).toBe(7);
  });
});

describe("#1620 refusals name their seam, and what is no project service goes by", () => {
  it("AC1: the peer's refusal and the undeclared service's refusal each name their own seam", () => {
    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new PeerAgent());
      });
    }).toThrow(expect.objectContaining({ seam: "service.write" }));
    expect(() =>
      inDryRun(scope(), () => refusedUnderDryRun(new Undeclared(), Undeclared).poke()),
    ).toThrow(expect.objectContaining({ seam: "service.undeclared" }));
  });

  it("AC1: a token that is no class is no service of the project", () => {
    const instance = { poke: () => "p" };

    expect(refusedUnderDryRun(instance, new InjectionToken<object>("t"))).toBe(instance);
  });

  it("AC1: an @Injectable that no source is known for is the framework's, not refused", () => {
    class Unsourced {
      poke(): string {
        return "p";
      }
    }
    recordComponent(Unsourced, { kind: "injectable", meta: { deps: [] } });
    const given = new Unsourced();

    expect(refusedUnderDryRun(given, Unsourced)).toBe(given);
  });
});
