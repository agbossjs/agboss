/**
 * review-014 B2 — an A2A call's data is masked as the contract DTO it was sent or read as: two peers whose contract
 * DTOs have one shape and different `sensitive` fields each keep their own fields hidden, whichever is listed first;
 * one peer whose input and output have one shape masks its input as the input and its output as the output; a call of
 * an agent no remembered contract names is hidden whole (fail closed).
 */
import { describe, expect, it } from "vitest";
import { PiiAction } from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { maskedOwnRecords } from "../../src/flow/runtime/child-own.js";

const HIDDEN_PEER_DATA = "<hidden: no contract of this A2A agent>";
import { rememberPeerDtos } from "../../src/pii/record-dtos.js";

class AlphaDto {
  @Text({ prompt: "a text" })
  text!: string;

  @Text({ prompt: "a code", sensitive: PiiAction.mask() })
  code!: string;
}

class BetaDto {
  @Text({ prompt: "a text", sensitive: PiiAction.mask() })
  text!: string;

  @Text({ prompt: "a code" })
  code!: string;
}

const SECRET = "alpha-code-1234";
const call = (agent: string) => ({
  agent,
  input: { text: "hi", code: SECRET },
  output: { text: "hi", code: SECRET },
  status: "succeeded",
});

const maskedCalls = (graph: object, calls: readonly object[]): readonly unknown[] =>
  (
    maskedOwnRecords({ graph } as never, { a2aCalls: calls } as never, "tenant") as {
      a2aCalls: readonly unknown[];
    }
  ).a2aCalls;

describe("B2: A2A contract DTOs of one shape", () => {
  it("two peers: each call is masked by its own agent's contract, not the first class of that shape", () => {
    const graph = { nodes: new Map(), dtos: new Map() };
    rememberPeerDtos(graph, [
      { agent: "beta-a2a-agent", input: BetaDto, output: BetaDto },
      { agent: "alpha-a2a-agent", input: AlphaDto, output: AlphaDto },
    ]);

    expect(maskedCalls(graph, [call("alpha-a2a-agent"), call("beta-a2a-agent")])).toMatchObject([
      { input: { text: "hi", code: "<code>" }, output: { text: "hi", code: "<code>" } },
      { input: { text: "<text>", code: SECRET }, output: { text: "<text>", code: SECRET } },
    ]);
  });

  it("one peer: its input is masked as its input DTO, its output as its output DTO", () => {
    const graph = { nodes: new Map(), dtos: new Map() };
    rememberPeerDtos(graph, [{ agent: "mixed-a2a-agent", input: BetaDto, output: AlphaDto }]);

    expect(maskedCalls(graph, [call("mixed-a2a-agent")])).toMatchObject([
      { input: { text: "<text>", code: SECRET }, output: { text: "hi", code: "<code>" } },
    ]);
  });

  it("a call of an agent no remembered contract names is hidden whole", () => {
    const graph = { nodes: new Map(), dtos: new Map() };
    rememberPeerDtos(graph, [{ agent: "alpha-a2a-agent", input: AlphaDto, output: AlphaDto }]);

    const [hidden] = maskedCalls(graph, [call("stranger-a2a-agent")]);
    expect(hidden).toMatchObject({ input: HIDDEN_PEER_DATA, output: HIDDEN_PEER_DATA });
    expect(JSON.stringify(hidden)).not.toContain(SECRET);
    const [failed] = maskedCalls(graph, [
      { agent: "stranger-a2a-agent", input: { taskId: "t" }, status: "failed" },
    ]);
    expect(failed).toEqual({
      agent: "stranger-a2a-agent",
      input: HIDDEN_PEER_DATA,
      status: "failed",
    });
  });
});
