/**
 * review-014 B2 — an A2A call's data is masked as its own agent's contract DTO: two peers whose contract DTOs have one
 * shape and different `sensitive` fields — each call keeps its own agent's fields hidden, whichever peer is listed
 * first.
 */
import { describe, expect, it } from "vitest";
import { PiiAction } from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { maskedOwnRecords } from "../../src/flow/runtime/child-own.js";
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

describe("B2: two peers' contract DTOs of one shape", () => {
  it("each A2A call is masked by its own agent's contract, not the first class of that shape", () => {
    const graph = { dtos: new Map() };
    rememberPeerDtos(graph, [
      { agent: "beta-a2a-agent", dtos: [BetaDto] },
      { agent: "alpha-a2a-agent", dtos: [AlphaDto] },
    ]);

    const { a2aCalls } = maskedOwnRecords(
      { graph },
      { a2aCalls: [call("alpha-a2a-agent"), call("beta-a2a-agent")] } as never,
      "tenant",
    ) as { a2aCalls: readonly unknown[] };

    expect(a2aCalls).toMatchObject([
      { input: { text: "hi", code: "<code>" }, output: { text: "hi", code: "<code>" } },
      { input: { text: "<text>", code: SECRET }, output: { text: "<text>", code: SECRET } },
    ]);
  });
});
