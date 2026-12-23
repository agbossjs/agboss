/**
 * review-014 B2 — the DTOs a workflow's kept records are masked by: its graph's, and the contract DTOs of the A2A
 * peers it reaches (`a2aContractDtosOf`, remembered at assembly), one map per graph, a peer's DTO never hiding a path's.
 */
import { describe, expect, it } from "vitest";
import { Injectable } from "../../src/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Text } from "../../src/dto/index.js";
import { a2aContractDtosOf } from "../../src/components/assemble-tools.js";
import { recordDtosOf, rememberPeerDtos } from "../../src/pii/record-dtos.js";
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

@A2AAgent({ name: "typed-a2a-agent", url: "http://agent.test", input: AskDto, output: ReplyDto })
class TypedAgent extends A2AClient<AskDto, ReplyDto> {}

@A2AAgent({ name: "untyped-a2a-agent", url: "http://agent.test" })
class UntypedAgent extends A2AClient {}

@Injectable()
class PlainService {}

const graphOf = (dtos: readonly DtoClass[]) => ({
  dtos: new Map(dtos.map((dto) => [dto.name, dto] as const)),
});

describe("B2: the DTOs a kept record is masked by", () => {
  it("a2aContractDtosOf: a typed peer's input and output; nothing of an untyped peer or a service", () => {
    expect(a2aContractDtosOf([TypedAgent, UntypedAgent, PlainService])).toEqual([AskDto, ReplyDto]);
    expect(a2aContractDtosOf([UntypedAgent, PlainService])).toEqual([]);
  });

  it("a graph with no peers is masked by its own map", () => {
    const graph = graphOf([PathDto]);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
    rememberPeerDtos(graph, []);
    expect(recordDtosOf(graph)).toBe(graph.dtos);
  });

  it("a graph's peers' DTOs join its own, one map per graph, a same-named path DTO kept", () => {
    class SameName {
      @Text({ prompt: "another class of the path's name" })
      other!: string;
    }
    Object.defineProperty(SameName, "name", { value: "PathDto" });
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [AskDto, SameName]);

    const dtos = recordDtosOf(graph);
    expect([...dtos.entries()]).toEqual([
      ["PathDto", PathDto],
      ["a2a:AskDto", AskDto],
      ["a2a:PathDto", SameName],
    ]);
    expect(recordDtosOf(graph)).toBe(dtos);
    expect(graph.dtos.size).toBe(1);
  });

  it("remembered again, a graph's map is built anew", () => {
    const graph = graphOf([PathDto]);
    rememberPeerDtos(graph, [AskDto]);
    const first = recordDtosOf(graph);
    rememberPeerDtos(graph, [ReplyDto]);

    expect([...recordDtosOf(graph).values()]).toEqual([PathDto, ReplyDto]);
    expect(recordDtosOf(graph)).not.toBe(first);
  });
});
