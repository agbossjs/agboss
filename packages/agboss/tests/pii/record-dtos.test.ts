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

const moduleOf = (providers: readonly unknown[]) =>
  ({ owner: "w", providers }) as unknown as Parameters<typeof a2aContractsOf>[1][number];

describe("B2: the A2A peers a workflow reaches", () => {
  it("a typed peer with its input and output; an untyped one with none; no service", () => {
    expect(a2aContractsOf([TypedAgent, UntypedAgent, PlainService], [])).toEqual([
      { agent: "typed-a2a-agent", dtos: [AskDto, ReplyDto] },
      { agent: "untyped-a2a-agent", dtos: [] },
    ]);
  });

  it("a peer a module binds to a token (provide(TOKEN, Peer)), and one reached through a class's deps", () => {
    expect(a2aContractsOf([], [moduleOf([provide(PEER, BoundAgent)])])).toEqual([
      { agent: "bound-a2a-agent", dtos: [PathDto, ReplyDto] },
    ]);
    expect(a2aContractsOf([PlainService], [moduleOf([TypedAgent])])).toEqual([
      { agent: "typed-a2a-agent", dtos: [AskDto, ReplyDto] },
    ]);
    expect(a2aContractsOf([UsesToken], [moduleOf([provide(PEER, BoundAgent)])])).toEqual([
      { agent: "bound-a2a-agent", dtos: [PathDto, ReplyDto] },
    ]);
  });
});

describe("B2: the DTOs a kept record is masked by", () => {
  it("a graph with no peers is masked by its own map", () => {
    const graph = graphOf([PathDto]);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
    rememberPeerDtos(graph, []);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
    expect([...callDtosOf(graph, "typed-a2a-agent").values()]).toEqual([PathDto]);
  });

  it("two peers' classes of one name are both kept, and a path's class of that name too", () => {
    const first = renamed(class {}, "PathDto");
    const second = renamed(class {}, "PathDto");
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [
      { agent: "a-a2a-agent", dtos: [first, AskDto] },
      { agent: "b-a2a-agent", dtos: [second, AskDto, PathDto] },
    ]);

    const dtos = recordDtosOf(graph);
    expect([...dtos.values()]).toEqual([PathDto, first, AskDto, second]);
    expect(recordDtosOf(graph)).toBe(dtos);
    expect(graph.dtos.size).toBe(1);
  });

  it("an A2A call's DTOs: its own agent's contract first, then every other, each once", () => {
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [
      { agent: "a-a2a-agent", dtos: [AskDto] },
      { agent: "b-a2a-agent", dtos: [ReplyDto, PathDto] },
    ]);

    const ofB = callDtosOf(graph, "b-a2a-agent");
    expect([...ofB.values()]).toEqual([ReplyDto, PathDto, AskDto]);
    expect(callDtosOf(graph, "b-a2a-agent")).toBe(ofB);
    expect([...callDtosOf(graph, "a-a2a-agent").values()]).toEqual([AskDto, PathDto, ReplyDto]);
    expect([...callDtosOf(graph, "unknown-a2a-agent").values()]).toEqual([
      PathDto,
      AskDto,
      ReplyDto,
    ]);
  });

  it("remembered again, a graph's maps are built anew", () => {
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [{ agent: "a-a2a-agent", dtos: [AskDto] }]);
    const first = recordDtosOf(graph);
    const call = callDtosOf(graph, "a-a2a-agent");
    rememberPeerDtos(graph, [{ agent: "a-a2a-agent", dtos: [ReplyDto] }]);

    expect([...recordDtosOf(graph).values()]).toEqual([PathDto, ReplyDto]);
    expect(recordDtosOf(graph)).not.toBe(first);
    expect([...callDtosOf(graph, "a-a2a-agent").values()]).toEqual([ReplyDto, PathDto]);
    expect(callDtosOf(graph, "a-a2a-agent")).not.toBe(call);
  });
});
