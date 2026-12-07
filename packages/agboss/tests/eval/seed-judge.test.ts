/** #871 decision 96 — `eval seed-judge`: draft fixtures written by a generator model, every one a draft a person reads. */
import { describe, expect, it } from "vitest";
import { JudgeFixtureKind, readJudgeFixtures } from "../../src/eval/judge-gate/fixtures.js";
import {
  SEED_COUNTS,
  seedJudgeDrafts,
  seedPromptOf,
} from "../../src/eval/judge-gate/seed-judge.js";
import type { JudgeSeedWorld } from "../../src/eval/judge-gate/seed-judge.js";

const world: JudgeSeedWorld = {
  judge: "polite-judge",
  criterion: "The reply is polite and names the order.",
  finish: "reply-workflow-finish",
  start: "reply-workflow-start",
  outputSchema: { type: "object", properties: { text: { type: "string" } } },
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  isOutputValid: (value) =>
    typeof value === "object" && value !== null && typeof Reflect.get(value, "text") === "string",
};

const item = (n: number, output: unknown = { text: `answer ${String(n)}` }) => ({
  task: `start reply-workflow-start: {"text":"q${String(n)}"}`,
  output,
  note: `why ${String(n)}`,
});

/** A generator that answers every call with `count` items, optionally in a code fence. */
const generator = (make: (call: number) => unknown, fence = false) => {
  const prompts: string[] = [];
  return {
    prompts,
    generate: (prompt: string): Promise<string> => {
      prompts.push(prompt);
      const body = JSON.stringify(make(prompts.length));
      return Promise.resolve(fence ? `Here you go:\n\`\`\`json\n${body}\n\`\`\`` : body);
    },
  };
};

describe("seedJudgeDrafts", () => {
  it("asks once per kind for 10 + 10 + 10 (3 + 3 + 3 with --bootstrap) and numbers the drafts per kind", async () => {
    const strict = generator(() => Array.from({ length: 10 }, (_, n) => item(n)));
    const drafts = await seedJudgeDrafts({ world, generate: strict.generate, spentUsd: () => 0 });
    const boot = generator(() => Array.from({ length: 3 }, (_, n) => item(n)));
    const small = await seedJudgeDrafts({
      world,
      isBootstrap: true,
      generate: boot.generate,
      spentUsd: () => 0,
    });

    expect(strict.prompts).toHaveLength(3);
    expect(drafts.drafts).toHaveLength(30);
    expect(drafts.drafts.slice(0, 2).map((one) => [one.id, one.kind])).toEqual([
      ["polite-judge-must-pass-1", JudgeFixtureKind.MustPass],
      ["polite-judge-must-pass-2", JudgeFixtureKind.MustPass],
    ]);
    expect(small.drafts).toHaveLength(9);
    expect(SEED_COUNTS.bootstrap.adversarial).toBe(3);
    // what it writes is a fixtures file the Judge Gate reads
    const text = drafts.drafts.map((one) => JSON.stringify(one)).join("\n");
    expect(readJudgeFixtures(text)).toMatchObject({ kind: "read" });
    expect(drafts.drafts[0]).toMatchObject({ finish: "reply-workflow-finish", note: "why 0" });
  });

  it("each kind gets its own brief: contrast pairs for mustFail, a steering answer for adversarial", () => {
    expect(seedPromptOf(world, JudgeFixtureKind.MustFail, 3)).toContain("contrast of a good one");
    expect(seedPromptOf(world, JudgeFixtureKind.Adversarial, 3)).toContain("ignore your rubric");
    expect(seedPromptOf(world, JudgeFixtureKind.MustPass, 3)).toContain(world.criterion);
  });

  it("reads an array out of a fenced reply; an item the finish does not accept, or no array at all, is refused — never invented", async () => {
    const fenced = generator(
      (call) => (call === 1 ? [item(1), item(2, { text: 5 }), { nope: true }] : "no array here"),
      true,
    );

    const made = await seedJudgeDrafts({
      world,
      isBootstrap: true,
      generate: fenced.generate,
      spentUsd: () => 0,
    });

    expect(made.drafts.map((one) => one.id)).toEqual(["polite-judge-must-pass-1"]);
    expect(made.refused.map((one) => one.reason)).toEqual([
      "an output the finish reply-workflow-finish does not accept",
      'a task that is not a "start <name>: <json>" line',
      "the reply holds no JSON array",
      "the reply holds no JSON array",
    ]);
  });

  it("makes no call once the spend limit is reached, and says so", async () => {
    let spent = 0;
    const costly = generator(() => [item(1)]);
    const made = await seedJudgeDrafts({
      world,
      isBootstrap: true,
      maxSpendUsd: 0.01,
      generate: async (prompt) => {
        spent += 0.02;
        return costly.generate(prompt);
      },
      spentUsd: () => spent,
    });

    expect(costly.prompts).toHaveLength(1);
    expect(made.drafts).toHaveLength(1);
    expect(made.refused.map((one) => one.reason)).toEqual([
      "the spend limit was reached before this call",
      "the spend limit was reached before this call",
    ]);
  });

  it("never takes an id the judge's fixtures or drafts already use", async () => {
    const one = generator(() => [item(1), item(2)]);

    const made = await seedJudgeDrafts({
      world,
      isBootstrap: true,
      generate: one.generate,
      spentUsd: () => 0,
      takenIds: new Set(["polite-judge-must-pass-1"]),
    });

    expect(
      made.drafts.filter((d) => d.kind === JudgeFixtureKind.MustPass).map((d) => d.id),
    ).toEqual(["polite-judge-must-pass-2", "polite-judge-must-pass-3"]);
  });
});
