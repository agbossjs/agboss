/**
 * #1703 Lane B — decision feature sets: a frozen catalog of features (AC1), each with its own version (AC2),
 * subsets of it (AC4). A feature's version is a content hash; its group and tags are not in it.
 */
import { describe, expect, it } from "vitest";
import {
  Decision,
  type BooleanAnswer,
  type ChoiceAnswer,
  type ScoreAnswer,
} from "../../src/llm/decisions.js";
import { diffFeatures, featureHashOf } from "../../src/llm/features/feature-hash.js";
import { defineFeatures, joinFeatures } from "../../src/llm/features/feature-set.js";

const tone = defineFeatures({
  group: "tone",
  tags: ["safety", "support"],
  features: {
    angry: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    urgency: Decision.score("How urgent?", ["none", "low", "high"]),
  },
});

const intent = defineFeatures({
  group: "intent",
  tags: ["support"],
  features: { refund: Decision.boolean("Does it ask for a refund?") },
});

describe("#1703 AC1: a feature set is a frozen catalog", () => {
  it("AC1: holds its features as questions by id, frozen", () => {
    expect(tone.ids).toEqual(["angry", "topic", "urgency"]);
    expect(tone.questions.angry).toEqual({
      type: "boolean",
      instructions: "Is the customer angry?",
    });
    expect(Object.isFrozen(tone)).toBe(true);
    expect(Object.isFrozen(tone.questions)).toBe(true);
    expect(Object.isFrozen(tone.hashes)).toBe(true);
  });

  it("AC1: an empty set is refused", () => {
    expect(() => defineFeatures({ features: {} })).toThrow(
      /\[feature-set\.invalid\].*at least one/u,
    );
    expect(() => joinFeatures()).toThrow(/\[feature-set\.invalid\].*at least one/u);
  });

  it.each(["", "has space", "dot.id", "ünï"])("AC1: the id %j is refused", (id) => {
    expect(() => defineFeatures({ features: { [id]: Decision.boolean("x") } })).toThrow(
      /\[feature-set\.invalid\].*letters, digits/u,
    );
  });

  it("AC1: sets split across files join into one; an id in two of them is refused", () => {
    const all = joinFeatures(tone, intent);
    expect(all.ids).toEqual(["angry", "refund", "topic", "urgency"]);
    expect(() => joinFeatures(tone, tone)).toThrow(/feature "angry" is in two sets/u);
  });

  it("AC1: a feature keeps the group and tags of the set that declared it", () => {
    const all = joinFeatures(tone, intent);
    expect(all.placementOf("angry")).toEqual({ group: "tone", tags: ["safety", "support"] });
    expect(all.placementOf("refund")).toEqual({ group: "intent", tags: ["support"] });
    expect(all.placementOf("nope")).toBeUndefined();
  });
});

describe("#1703 AC2: every feature has its own version", () => {
  const base = Decision.choice("What is it about?", { billing: "money", tech: null });

  it("AC2: a feature's version is a content hash of its id, kind, instructions and criteria", () => {
    expect(featureHashOf("topic", base)).toMatch(/^[0-9a-f]{64}$/u);
    expect(featureHashOf("topic", base)).toBe(
      featureHashOf(
        "topic",
        Decision.choice("What is it about?", { billing: "money", tech: null }),
      ),
    );
    const changes = [
      featureHashOf("topics", base),
      featureHashOf(
        "topic",
        Decision.choice("What is this about?", { billing: "money", tech: null }),
      ),
      featureHashOf("topic", Decision.choice("What is it about?", { billing: "cash", tech: null })),
      featureHashOf(
        "topic",
        Decision.choice("What is it about?", { billing: "money", tech: null, other: null }),
      ),
      featureHashOf("topic", Decision.boolean("What is it about?")),
    ];
    for (const changed of changes) expect(changed).not.toBe(featureHashOf("topic", base));
    expect(new Set(changes).size).toBe(changes.length);
  });

  it("AC2: a score's levels and a boolean's meanings are in its version", () => {
    const score = (levels: readonly string[]) =>
      featureHashOf("u", Decision.score("How urgent?", levels));
    expect(score(["a", "b"])).not.toBe(score(["a", "c"]));
    expect(score(["a", "b"])).not.toBe(score(["a", "b", "c"]));
    expect(score(["a", "b"])).not.toBe(score(["b", "a"]));
    const yes = (criteria?: { true: string; false: string }) =>
      featureHashOf("b", Decision.boolean("Is it?", criteria));
    expect(yes({ true: "yes", false: "no" })).not.toBe(yes());
    expect(yes({ true: "yes", false: "no" })).not.toBe(yes({ true: "yes", false: "nope" }));
  });

  it("AC2: the group and tags are not in a feature's version or the set's", () => {
    const moved = defineFeatures({
      group: "elsewhere",
      tags: [],
      features: {
        angry: tone.questions.angry,
        topic: tone.questions.topic,
        urgency: tone.questions.urgency,
      },
    });
    expect(moved.hashes).toEqual(tone.hashes);
    expect(moved.hash).toBe(tone.hash);
  });

  it("AC2: the set's version is the hash of its members, whatever order they were declared in", () => {
    const reordered = defineFeatures({
      features: {
        urgency: tone.questions.urgency,
        angry: tone.questions.angry,
        topic: tone.questions.topic,
      },
    });
    expect(reordered.hash).toBe(tone.hash);
    const changed = defineFeatures({
      features: { ...tone.questions, angry: Decision.boolean("Is the customer furious?") },
    });
    expect(changed.hash).not.toBe(tone.hash);
    expect(changed.hashes.topic).toBe(tone.hashes.topic);
    expect(changed.hashes.angry).not.toBe(tone.hashes.angry);
  });

  it("AC2: the diff of two versions: added, removed, changed; a renamed id is removed and added", () => {
    const after = defineFeatures({
      features: {
        furious: tone.questions.angry,
        topic: Decision.choice("What is it about?", { billing: "money", tech: "a fault" }),
        urgency: tone.questions.urgency,
        refund: intent.questions.refund,
      },
    });
    expect(diffFeatures(tone.hashes, after.hashes)).toEqual({
      added: ["furious", "refund"],
      removed: ["angry"],
      changed: ["topic"],
    });
    expect(diffFeatures(tone.hashes, tone.hashes)).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe("#1703 AC4: a caller asks a part of the set", () => {
  const all = joinFeatures(tone, intent);

  it("AC4: by group, by tag, by ids", () => {
    expect(all.pick({ groups: ["intent"] }).ids).toEqual(["refund"]);
    expect(all.pick({ tags: ["safety"] }).ids).toEqual(["angry", "topic", "urgency"]);
    expect(all.pick({ tags: ["support"] }).ids).toEqual(["angry", "refund", "topic", "urgency"]);
    expect(all.pick({ ids: ["angry", "refund"] }).ids).toEqual(["angry", "refund"]);
  });

  it("AC4: the selections narrow each other", () => {
    expect(all.pick({ groups: ["tone"], ids: ["angry", "refund"] }).ids).toEqual(["angry"]);
    expect(all.pick({ groups: ["tone"], tags: ["nope"] }).ids).toEqual([]);
  });

  it("AC4: a picked feature keeps its version; a pick by ids is typed by them", () => {
    const part = all.pick({ ids: ["angry"] });
    expect(part.hashes).toEqual({ angry: tone.hashes.angry });
    expect(Object.isFrozen(part)).toBe(true);
  });

  it("AC4: a pick that finds none is an empty set (a decision refuses it: no question)", () => {
    expect(all.pick({ groups: ["none"] }).questions).toEqual({});
  });
});
