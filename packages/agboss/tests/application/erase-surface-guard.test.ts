/** #1664: every infrastructure store that keeps a person's data is in the erase surface — the next store (#1665's experiments) cannot be forgotten. */
import { describe, expect, it } from "vitest";
import { ErasureAction } from "../../src/infrastructure/data-map.js";
import { dataMapOf } from "../../src/infrastructure/data-map.js";
import { ERASE_STORE_KEYS } from "../../src/application/erasure-stores.js";
import {
  INFRASTRUCTURE_DEFAULTS,
  infrastructureOf,
  InMemoryCheckpointSaver,
} from "../../src/infrastructure/contracts.js";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";

/** Stores that keep rows of a person yet erase by another way, each with its reason. */
const ERASED_ELSEWHERE: Readonly<Record<string, string>> = {
  executionLeases: "the lease store is the surface's `leases`, the home of the erasure jobs",
};

/** The infrastructure of an application with each store as an empty instance of its built-in default. */
const infrastructure = infrastructureOf((contract) => {
  if (contract === BaseCheckpointSaver) return new InMemoryCheckpointSaver();
  const made = typeof contract === "function" ? INFRASTRUCTURE_DEFAULTS.get(contract) : undefined;
  return made === undefined ? {} : Object.create(made.prototype);
});

const holdsData = (value: unknown): boolean => {
  const target = value instanceof OrderedCheckpointSaver ? value.saver : value;
  if (typeof target !== "object" || target === null) return false;
  const map = dataMapOf(target.constructor);
  return Object.values(map?.collections ?? {}).some((c) => c.erasure !== ErasureAction.Keep);
};

describe("the erase surface reaches every store that keeps a person's data (#1664)", () => {
  const keeping = Object.entries(infrastructure)
    .filter(([, value]) => holdsData(value))
    .map(([key]) => key);

  it("finds the stores that hold data (the guard is not vacuous)", () => {
    expect(keeping).toContain("a2aDirectMessages");
    expect(keeping).toContain("reflectionRollups");
    expect(keeping).toContain("experiments");
  });

  it.each(keeping)("%s is in the erase surface or says why it is not", (key) => {
    const isErased = (ERASE_STORE_KEYS as readonly string[]).includes(key);
    expect(isErased || key in ERASED_ELSEWHERE).toBe(true);
  });

  it("lists no key that is no store of the infrastructure", () => {
    expect(ERASE_STORE_KEYS.filter((key) => !(key in infrastructure))).toEqual([]);
  });
});
