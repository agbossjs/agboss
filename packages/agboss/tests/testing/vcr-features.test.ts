/**
 * #1703 AC2: a cassette keeps, with every recorded decision over a feature set, each feature's version. A
 * feature that changed since marks only the calls that asked it stale (`StaleCassetteError`, change
 * `feature`, naming the features); a call over other features still replays, and `record-stale` records
 * only the stale ones anew.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CassetteChange,
  CassetteMissingError,
  StaleCassetteError,
} from "../../src/testing/index.js";
import { Cassette } from "../../src/testing/vcr-cassette.js";
import { decideOf } from "../../src/testing/vcr-calls.js";
import { NO_HASHES } from "../../src/testing/vcr-hashes.js";
import { changedFeaturesOf, staleFeaturesOf } from "../../src/testing/vcr-feature-check.js";
import { readCassette, type Interaction } from "../../src/testing/vcr-file.js";
import { CostSource } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";
import { Decision } from "../../src/llm/decisions.js";
import { defineFeatures } from "../../src/llm/features/feature-set.js";
import type { DecideSpec, ModelGateway } from "../../src/llm/gateway.js";

const tone = defineFeatures({
  features: { angry: Decision.boolean("Is it angry?"), topic: Decision.boolean("Is it a topic?") },
});
const intent = defineFeatures({ features: { refund: Decision.boolean("Does it ask a refund?") } });

const outcome = {
  answers: { x: { type: "boolean", probability: 0.5 } },
  usage: {
    caller: "judge:j",
    model: "m",
    provider: "p",
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: usd(0),
    costSource: CostSource.Api,
  },
} as const;

const specOf = (set: {
  questions: DecideSpec["request"]["questions"];
  hashes: Readonly<Record<string, string>>;
}): DecideSpec => ({
  caller: "judge:j",
  model: "m",
  request: {
    state: "hello",
    questions: set.questions,
    featureSet: { name: undefined, hash: "h", origin: "h", hashes: set.hashes },
  },
});

const real = (calls: DecideSpec[]) => (): ModelGateway => ({
  chatModel: () => {
    throw new Error("no chat");
  },
  routeTo: () => {
    throw new Error("no route");
  },
  decide: (spec) => {
    calls.push(spec);
    return Promise.resolve(outcome);
  },
});

const fileOf = (): string => join(mkdtempSync(join(tmpdir(), "vcr-features-")), "c.cassette.json");

/** The two calls recorded: one over `tone`, one over `intent`. */
async function recorded(file: string): Promise<void> {
  const cassette = Cassette.recording(file, NO_HASHES);
  await decideOf(cassette, real([]), specOf(tone));
  await decideOf(cassette, real([]), specOf(intent));
}

const changedTone = defineFeatures({
  features: { angry: Decision.boolean("Is it furious?"), topic: tone.questions.topic },
});

describe("#1703 AC2: VCR staleness is per feature", () => {
  it("AC2: a recorded decision keeps each feature's version", async () => {
    const file = fileOf();
    await recorded(file);

    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      interactions: { features?: unknown }[];
    };
    const featured = stored.interactions.map((one) => one.features);
    expect(featured).toContainEqual(tone.hashes);
    expect(featured).toContainEqual(intent.hashes);
  });

  it("AC2: the same features replay", async () => {
    const file = fileOf();
    await recorded(file);
    const cassette = Cassette.replaying(file, NO_HASHES, (failure) => failure);

    await expect(decideOf(cassette, real([]), specOf(tone))).resolves.toEqual(outcome);
    await expect(decideOf(cassette, real([]), specOf(intent))).resolves.toEqual(outcome);
  });

  it("AC2: a changed feature makes the calls that asked it stale, naming it", async () => {
    const file = fileOf();
    await recorded(file);
    const cassette = Cassette.replaying(file, NO_HASHES, (failure) => failure);

    const failure: unknown = await decideOf(cassette, real([]), specOf(changedTone)).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(StaleCassetteError);
    expect(failure).toMatchObject({ changes: [CassetteChange.Feature], features: ["angry"] });
    expect((failure as Error).message).toContain("angry");
  });

  it("AC2: a call over other features is not stale: it still replays", async () => {
    const file = fileOf();
    await recorded(file);
    const cassette = Cassette.replaying(file, NO_HASHES, (failure) => failure);

    await expect(decideOf(cassette, real([]), specOf(intent))).resolves.toEqual(outcome);
  });

  it("AC2: a request with no recording and no changed feature is missing, not stale", async () => {
    const file = fileOf();
    await recorded(file);
    const cassette = Cassette.replaying(file, NO_HASHES, (failure) => failure);

    const failure: unknown = await decideOf(
      cassette,
      real([]),
      specOf(tone.pick({ ids: ["angry"] })),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CassetteMissingError);
  });

  it("AC2: record-stale records the stale call anew and keeps the other", async () => {
    const file = fileOf();
    await recorded(file);
    const calls: DecideSpec[] = [];
    const cassette = Cassette.recordingStale(file, NO_HASHES, (failure) => failure);

    await decideOf(cassette, real(calls), specOf(changedTone));
    await decideOf(cassette, real(calls), specOf(intent));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.featureSet?.hashes).toEqual(changedTone.hashes);
    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      interactions: { features?: unknown }[];
    };
    expect(stored.interactions.map((one) => one.features)).toContainEqual(changedTone.hashes);
  });

  it("AC2: a decision of ad hoc questions keeps no features", async () => {
    const file = fileOf();
    const cassette = Cassette.recording(file, NO_HASHES);
    await decideOf(cassette, real([]), {
      caller: "judge:j",
      model: "m",
      request: { state: "x", questions: { q: Decision.boolean("?") } },
    });

    const stored = JSON.parse(readFileSync(file, "utf8")) as { interactions: object[] };
    expect(stored.interactions[0]).not.toHaveProperty("features");
  });
});

describe("#1703 AC2: `agboss gate check` finds the stale features without a test", () => {
  it("AC2: a decision whose feature changed is stale, by its component, naming the feature", async () => {
    const file = fileOf();
    await recorded(file);
    const { interactions } = readCassette(file);

    expect(staleFeaturesOf(interactions, [{ featureSets: [changedTone, intent] }])).toEqual([
      { component: "j", features: ["angry"] },
    ]);
  });

  it("AC2: unchanged features, or features the application has no set for, are not stale", async () => {
    const file = fileOf();
    await recorded(file);
    const { interactions } = readCassette(file);

    expect(staleFeaturesOf(interactions, [{ featureSets: [tone, intent] }])).toEqual([]);
    expect(staleFeaturesOf(interactions, [{}])).toEqual([]);
    expect(staleFeaturesOf(interactions, [{ featureSets: [] }])).toEqual([]);
  });
});

/** A recorded decision over features, as a cassette keeps it: the versions each feature had. */
const decided = (
  key: string,
  request: string,
  features: Readonly<Record<string, string>>,
  component?: string,
): Interaction => ({
  kind: "decide",
  key,
  request,
  outcome,
  features,
  ...(component === undefined ? {} : { component }),
});

describe("#1703 AC2: the static check of recorded features", () => {
  const current = defineFeatures({
    features: {
      topic: Decision.boolean("Is it a topic?"),
      angry: Decision.boolean("Is it angry?"),
    },
  });

  it("AC2: a decision's own component is named, not the one its key says", () => {
    const stale = staleFeaturesOf(
      [decided("judge:j", "r", { angry: "old" }, "named")],
      [{ featureSets: [current] }],
    );

    expect(stale).toEqual([{ component: "named", features: ["angry"] }]);
  });

  it("AC2: a decision without its own component is named by its key, and its features are sorted", () => {
    const stale = staleFeaturesOf(
      [decided("judge:j", "r", { topic: "old", angry: "old" })],
      [{ featureSets: [current] }],
    );

    expect(stale).toEqual([{ component: "j", features: ["angry", "topic"] }]);
  });

  it("AC2: the features that changed in a call of the same caller, sorted and once each", () => {
    const interactions = [
      decided("judge:j", "r1", { topic: "old", angry: "old" }),
      decided("judge:j", "r2", { angry: "old" }),
    ];

    expect(changedFeaturesOf(interactions, "judge:j", "r3", current.hashes)).toEqual([
      "angry",
      "topic",
    ]);
  });

  it("AC2: a recording that answers this very request leaves nothing changed", () => {
    const interactions = [
      decided("judge:j", "r1", { angry: "old" }),
      decided("judge:j", "r2", { angry: "old" }),
    ];

    expect(changedFeaturesOf(interactions, "judge:j", "r1", current.hashes)).toEqual([]);
  });

  it("AC2: another caller's decision, or another kind of call, does not mark this one changed", () => {
    const interactions: Interaction[] = [
      decided("judge:other", "r1", { angry: "old" }),
      {
        kind: "chat",
        key: "judge:j",
        request: "r1",
        reply: { content: "x" },
        features: { topic: "old" },
      },
    ];

    expect(changedFeaturesOf(interactions, "judge:j", "r2", current.hashes)).toEqual([]);
  });
});
