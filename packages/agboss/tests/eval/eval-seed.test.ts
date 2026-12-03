/**
 * #870 — `$0` seeding of node suites: drafts from a VCR cassette (what was observed, nothing
 * expected, no input — a cassette keeps a hash of its requests) and structural drafts from a DTO's
 * constraints; a route nothing reaches is listed as unresolved and gets no draft.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalSuite, evalCase } from "../../src/eval/index.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { seedSuite } from "../../src/eval/seed/seed.js";
import { structuralInputsOf } from "../../src/eval/seed/seed-structural.js";
import { Enum, Integer, Text } from "../../src/dto/index.js";
import { DeskAgent, EvalDeskApplication } from "../flow/fixtures/eval-desk.fixture.js";
import { CreditApplication, DeskRouter } from "../flow/fixtures/credit.fixture.js";

const dir = mkdtempSync(join(tmpdir(), "seed-"));

const cassette = (interactions: readonly object[]): string => {
  const file = join(dir, `c${String(Math.random()).slice(2)}.cassette.json`);
  writeFileSync(file, JSON.stringify({ version: 2, interactions }));
  return file;
};

const chat = (component: string, reply: object) => ({
  kind: "chat",
  key: `agent:${component}`,
  component,
  request: "hash",
  reply,
});

@EvalSuite({
  name: "desk-seed-eval-suite",
  target: DeskAgent,
  tenant: { tenantId: "t", plan: "pro" },
  execution: { userId: "u" },
  cases: [evalCase({ name: "x", input: "y" })],
})
class DeskSeedEvalSuite {}

@EvalSuite({
  name: "router-seed-eval-suite",
  target: DeskRouter,
  cases: [evalCase({ name: "x", input: "y" })],
})
class RouterSeedEvalSuite {}

describe("#870: seeding from a cassette", () => {
  it("a recorded visit is a draft that shows what was observed and expects nothing", () => {
    const file = cassette([
      chat("desk-agent", {
        content: "",
        tool_calls: [{ name: "get-order-tool", args: { orderId: "7" }, id: "1" }],
      }),
      chat("desk-agent", { content: "Order 7 is lost, sorry." }),
      chat("other-agent", { content: "not ours" }),
    ]);

    const seeded = seedSuite(checkEvalSuite(EvalDeskApplication, DeskSeedEvalSuite), {
      cassette: file,
    });

    const [draft] = seeded.drafts;
    expect(draft).toEqual({
      name: "desk-agent-from-cassette-1",
      source: "cassette",
      observed: {
        toolCalls: [{ tool: "get-order-tool", input: { orderId: "7" } }],
        answer: "Order 7 is lost, sorry.",
      },
      needs: ["input"],
    });
    expect(draft).not.toHaveProperty("expected");
    expect(draft).not.toHaveProperty("input");
  });

  it("a router's recorded decisions are observed routes; a route nothing reaches is unresolved, with no draft", () => {
    const file = cassette([
      {
        kind: "decision",
        key: "router:desk-router",
        component: "desk-router",
        request: "h",
        outcome: { kind: "decided", decision: { next: "order-intake-agent", reason: "an order" } },
      },
    ]);

    const seeded = seedSuite(checkEvalSuite(CreditApplication, RouterSeedEvalSuite), {
      cassette: file,
    });

    expect(seeded.drafts.map((draft) => draft.observed)).toEqual([{ route: "order-intake-agent" }]);
    expect(seeded.unresolved).toEqual([
      { what: "route no-order-workflow-finish", reason: "no recorded run reaches it" },
    ]);
  });
});

describe("#870: structural seeding", () => {
  class BoundedDto {
    @Text({ prompt: "a name", maxLength: 4 })
    name!: string;

    @Integer({ prompt: "a count", min: 2, max: 9 })
    count!: number;

    @Enum(["a", "b"])
    kind!: "a" | "b";
  }

  it("makes the lowest valid input and one per bounded field at its upper bound, each checked by the DTO", () => {
    const { inputs, refused } = structuralInputsOf(BoundedDto, 10);

    expect(refused).toEqual([]);
    expect(inputs).toEqual([
      { name: "a", count: 2, kind: "a" },
      { name: "aaaa", count: 2, kind: "a" },
      { name: "a", count: 9, kind: "a" },
      { name: "a", count: 2, kind: "b" },
    ]);
  });

  it("an agent whose input is one DTO field gets structural drafts that need nothing and observe nothing", () => {
    const seeded = seedSuite(checkEvalSuite(EvalDeskApplication, DeskSeedEvalSuite), { count: 3 });

    expect(seeded.drafts[0]).toEqual({
      name: "desk-agent-structural-1",
      source: "structural",
      input: { message: { text: "a" } },
      needs: [],
    });
    expect(seeded.drafts[0]).not.toHaveProperty("observed");
  });
});
