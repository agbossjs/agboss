/**
 * review-014 B2 — the DTOs a workflow's kept records are masked by: its graph's, and the contract DTOs of the A2A
 * peers it reaches (`a2aContractsOf`, remembered at assembly) — each class kept by identity, never dropped for its
 * name; an A2A call masked by its own agent's contract first.
 */
import { describe, expect, it } from "vitest";
import { Injectable, InjectionToken, provide } from "../../src/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Text } from "../../src/dto/index.js";
import { a2aContractsOf } from "../../src/components/assemble-tools.js";
import { callDtosOf, recordDtosOf, rememberPeerDtos } from "../../src/pii/record-dtos.js";
import type { DtoClass } from "../../src/dto/types.js";
import type { Provider } from "../../src/components/injection.js";
import type { ProviderModule } from "../../src/components/container/registrations.js";

class PathDto {
  @Text({ prompt: "a path's value" })
  text!: string;
}

class AskDto {
  @Text({ prompt: "a peer's question" })
  text!: string;
}

class ReplyDto {
  @Text({ prompt: "a peer's answer" })
  text!: string;
}

/** A class of another name's: `name` set to `named`. */
const renamed = <T extends DtoClass>(dto: T, named: string): T => {
  Object.defineProperty(dto, "name", { value: named });
  return dto;
};

@A2AAgent({ name: "typed-a2a-agent", url: "http://agent.test", input: AskDto, output: ReplyDto })
class TypedAgent extends A2AClient<AskDto, ReplyDto> {}

@A2AAgent({ name: "untyped-a2a-agent", url: "http://agent.test" })
class UntypedAgent extends A2AClient {}

@A2AAgent({ name: "bound-a2a-agent", url: "http://agent.test", input: PathDto, output: ReplyDto })
class BoundAgent extends A2AClient<PathDto, ReplyDto> {}

@Injectable()
class PlainService {}

const PEER = new InjectionToken<BoundAgent>("peer");

@Injectable({ deps: [PEER] })
class UsesToken {
  constructor(readonly peer: BoundAgent) {}
}

const graphOf = (dtos: readonly DtoClass[]) => ({
  dtos: new Map(dtos.map((dto) => [dto.name, dto] as const)),
});

const moduleOf = (providers: readonly Provider[]): ProviderModule => ({ owner: "w", providers });

describe("B2: the A2A peers a workflow reaches", () => {
  it("a typed peer with its input and output; an untyped one with none; no service", () => {
    expect(a2aContractsOf([TypedAgent, UntypedAgent, PlainService], [])).toEqual([
      { agent: "typed-a2a-agent", input: AskDto, output: ReplyDto },
      { agent: "untyped-a2a-agent", input: undefined, output: undefined },
    ]);
  });

  it("a peer a module binds to a token (provide(TOKEN, Peer)), and one reached through a class's deps", () => {
    const bound = { agent: "bound-a2a-agent", input: PathDto, output: ReplyDto };
    expect(a2aContractsOf([], [moduleOf([provide(PEER, BoundAgent)])])).toEqual([bound]);
    expect(a2aContractsOf([PlainService], [moduleOf([TypedAgent])])).toEqual([
      { agent: "typed-a2a-agent", input: AskDto, output: ReplyDto },
    ]);
    expect(a2aContractsOf([UsesToken], [moduleOf([provide(PEER, BoundAgent)])])).toEqual([bound]);
  });

  it("a peer instance a module binds to a token (provide(TOKEN, new Peer())); no other value", () => {
    const INSTANCE = new InjectionToken<BoundAgent>("peer-instance", { effect: "writes-external" });
    const VALUE = new InjectionToken<{ readonly n: number }>("value");
    const TEXT = new InjectionToken<string>("text");
    expect(
      a2aContractsOf(
        [],
        [
          moduleOf([
            provide(INSTANCE, new BoundAgent()),
            provide(VALUE, { n: 1 }),
            provide(TEXT, "x"),
          ]),
        ],
      ),
    ).toEqual([{ agent: "bound-a2a-agent", input: PathDto, output: ReplyDto }]);
  });
});

describe("B2: the DTOs a kept record is masked by", () => {
  it("a graph with no peers is masked by its own map; a graph never assembled masks a call by its own map too", () => {
    const graph = graphOf([PathDto]);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
    expect(callDtosOf(graph, "typed-a2a-agent", "input")).toBe(graph.dtos);
    rememberPeerDtos(graph, []);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
    expect(callDtosOf(graph, "typed-a2a-agent", "input")).toBeUndefined();
  });

  it("two peers' classes of one name are both kept, and a path's class of that name too", () => {
    const first = renamed(
      class {
        @Text({ prompt: "one peer's value" })
        one!: string;
      },
      "PathDto",
    );
    const second = renamed(
      class {
        @Text({ prompt: "another peer's value" })
        other!: string;
      },
      "PathDto",
    );
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [
      { agent: "a-a2a-agent", input: first, output: AskDto },
      { agent: "b-a2a-agent", input: second, output: PathDto },
      { agent: "c-a2a-agent", output: AskDto },
    ]);

    const dtos = recordDtosOf(graph);
    expect([...dtos.values()]).toEqual([PathDto, first, AskDto, second]);
    expect(recordDtosOf(graph)).toBe(dtos);
    expect(graph.dtos.size).toBe(1);
  });

  it("an A2A call's DTOs: its agent's DTO of that side first, its other side's, then every other, each once", () => {
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [
      { agent: "a-a2a-agent", input: AskDto },
      { agent: "b-a2a-agent", input: ReplyDto, output: PathDto },
    ]);

    const input = callDtosOf(graph, "b-a2a-agent", "input");
    expect([...(input?.values() ?? [])]).toEqual([ReplyDto, PathDto, AskDto]);
    expect(callDtosOf(graph, "b-a2a-agent", "input")).toBe(input);
    expect([...(callDtosOf(graph, "b-a2a-agent", "output")?.values() ?? [])]).toEqual([
      PathDto,
      ReplyDto,
      AskDto,
    ]);
    expect([...(callDtosOf(graph, "a-a2a-agent", "output")?.values() ?? [])]).toEqual([
      AskDto,
      PathDto,
      ReplyDto,
    ]);
    expect(callDtosOf(graph, "unknown-a2a-agent", "input")).toBeUndefined();
  });

  it("remembered again, a graph's maps are built anew", () => {
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [{ agent: "a-a2a-agent", input: AskDto }]);
    const first = recordDtosOf(graph);
    const call = callDtosOf(graph, "a-a2a-agent", "input");
    rememberPeerDtos(graph, [{ agent: "a-a2a-agent", input: ReplyDto }]);

    expect([...recordDtosOf(graph).values()]).toEqual([PathDto, ReplyDto]);
    expect(recordDtosOf(graph)).not.toBe(first);
    expect([...(callDtosOf(graph, "a-a2a-agent", "input")?.values() ?? [])]).toEqual([
      ReplyDto,
      PathDto,
    ]);
    expect(callDtosOf(graph, "a-a2a-agent", "input")).not.toBe(call);
  });
});
