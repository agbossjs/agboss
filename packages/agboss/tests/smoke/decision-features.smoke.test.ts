import { describe, expect, it } from "vitest";
import { readDecision } from "../../src/llm/decision-response.js";
import { Decision } from "../../src/llm/decisions.js";
import { defineFeatures } from "../../src/llm/features/feature-set.js";
import { createJevClient } from "../../src/llm/jev-client.js";
import { seconds } from "../../src/units/index.js";

// #1703: a real decision model answers a catalog of 320 features — booleans, choices and scores — in ONE call, and a score
// comes back as the provider's fractional value with its integer level. Only via `make smoke`, skipped without
// OPEN_ROUTER_KEY. Never in CI.
const TOPICS = [
  "billing",
  "shipping",
  "refund",
  "login",
  "invoice",
  "delivery",
  "warranty",
  "discount",
];

describe.skipIf(!process.env.OPEN_ROUTER_KEY)(
  "smoke: decision feature sets on gemini-decision-2",
  () => {
    it("320 features in one call, a score answered as a fraction with its level", async () => {
      const features = defineFeatures({
        features: Object.fromEntries(
          Array.from({ length: 320 }, (_, at) => {
            const topic = TOPICS[at % TOPICS.length] ?? "billing";
            const id = `f${String(at)}`;
            if (at % 3 === 0)
              return [id, Decision.boolean(`Does the message talk about ${topic}?`)];
            if (at % 3 === 1)
              return [
                id,
                Decision.choice(`The tone about ${topic}?`, { calm: "no emotion", upset: "angry" }),
              ];
            return [
              id,
              Decision.score(`How urgent is the ${topic} matter?`, ["no", "somewhat", "very"]),
            ];
          }),
        ),
      });
      const client = createJevClient(
        { apiKey: process.env.OPEN_ROUTER_KEY, baseUrl: "https://openrouter.ai/api/v1" },
        fetch,
        seconds(280),
      );
      const model = "google/gemini-decision-2";

      const raw = await client({
        model,
        state: "I was charged twice for my invoice and nobody answers. I need the refund today!",
        questions: features.questions,
      });
      const outcome = readDecision(raw, {
        caller: "smoke:features",
        model,
        questions: features.questions,
      });

      expect(Object.keys(outcome.answers)).toHaveLength(320);
      const scores = Object.values(outcome.answers).flatMap((answer) =>
        answer.type === "score" ? [answer] : [],
      );
      expect(scores.length).toBeGreaterThan(100);
      for (const one of scores) {
        expect(one.score).toBeGreaterThanOrEqual(0);
        expect(one.score).toBeLessThanOrEqual(2);
        expect(Number.isInteger(one.level)).toBe(true);
      }
    });
  },
);
