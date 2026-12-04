/** #1466 — the identity digests of a judge's prompt and model, and the meaning of a policy file. */
import { describe, expect, it } from "vitest";
import { canonicalDigest } from "../../src/trust/canonical.js";
import {
  modelIdentityDigest,
  promptIdentityDigest,
  type PromptIdentity,
} from "../../src/trust/digests.js";
import { policyOfYaml } from "../../src/trust/policy-file.js";

const prompt: PromptIdentity = {
  templateDigest: "t",
  variablesDigest: "v",
  renderedPromptDigest: "r",
  schemaHash: "s",
};

describe("promptIdentityDigest", () => {
  it("is the canonical digest of the four parts, and each of them changes it", () => {
    const digest = promptIdentityDigest(prompt);
    expect(digest).toBe(canonicalDigest({ ...prompt }));
    for (const key of Object.keys(prompt) as (keyof PromptIdentity)[])
      expect(promptIdentityDigest({ ...prompt, [key]: "other" })).not.toBe(digest);
  });

  it("names the empty part in the error and never answers", () => {
    for (const key of Object.keys(prompt) as (keyof PromptIdentity)[])
      expect(() => promptIdentityDigest({ ...prompt, [key]: "" })).toThrow(
        `[eval.identity-incomplete] promptIdentity.${key} is empty`,
      );
  });

  it("an error is a TypeError", () => {
    expect(() => promptIdentityDigest({ ...prompt, schemaHash: "" })).toThrow(TypeError);
  });
});

describe("modelIdentityDigest", () => {
  const model = { provider: "p", model: "m" };

  it("names the empty part", () => {
    expect(() => modelIdentityDigest({ ...model, provider: "" })).toThrow(
      "[eval.identity-incomplete] modelIdentity.provider is empty",
    );
    expect(() => modelIdentityDigest({ ...model, model: "" })).toThrow(
      "[eval.identity-incomplete] modelIdentity.model is empty",
    );
  });

  it("a model with no fallback chain is the same as one with an empty chain, and the chain is part of the digest", () => {
    const none = modelIdentityDigest(model);
    expect(modelIdentityDigest({ ...model, fallbackChain: [] })).toBe(none);
    expect(none).toBe(canonicalDigest({ provider: "p", model: "m", fallbackChain: [] }));
    expect(
      modelIdentityDigest({ ...model, fallbackChain: [{ provider: "q", model: "n" }] }),
    ).not.toBe(none);
  });

  it("an endpoint on the primary or on any hop changes nothing", () => {
    const hop = { provider: "q", model: "n" };
    const chain = [hop];
    const plain = modelIdentityDigest({ ...model, fallbackChain: chain });
    expect(
      modelIdentityDigest({
        ...model,
        endpoint: "https://proxy.example",
        fallbackChain: [{ ...hop, endpoint: "https://other.example" }],
      }),
    ).toBe(plain);
  });

  it("the snapshot, the dialect and the parameters are part of it", () => {
    const plain = modelIdentityDigest(model);
    expect(modelIdentityDigest({ ...model, modelSnapshot: "2026-01" })).not.toBe(plain);
    expect(modelIdentityDigest({ ...model, dialect: "d" })).not.toBe(plain);
    expect(modelIdentityDigest({ ...model, generationParameters: { temperature: 0 } })).not.toBe(
      plain,
    );
  });
});

describe("policyOfYaml", () => {
  it("is the parsed value: comments and layout are no change", () => {
    expect(policyOfYaml("# a note\nlevel: hardware\nitems:\n  - a\n  - b\n")).toEqual({
      level: "hardware",
      items: ["a", "b"],
    });
    expect(policyOfYaml("items: [a, b]\nlevel: hardware")).toEqual(
      policyOfYaml("level: hardware\nitems:\n- a\n- b\n"),
    );
  });

  it("reads the core schema only: a date or a boolean spelled yes stays what the core schema says", () => {
    expect(policyOfYaml("on: yes\nwhen: 2026-01-01")).toEqual({ on: "yes", when: "2026-01-01" });
  });
});
