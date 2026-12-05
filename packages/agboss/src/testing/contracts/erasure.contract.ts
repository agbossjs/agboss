import { describe, it } from "vitest";
import { erasureCases } from "./erasure-cases.js";
import type { ErasureContractTarget } from "./erasure-data.js";

/**
 * `erasureContract` (#1472): a canary in every field of every record a set's stores can hold, one scope erased (an actor:
 * anonymised), the backend's own raw rows read — the subject's canary is nowhere and every other is where it was. Registered as
 * `erasure (<name>)`; a case that waits for a decision is registered as one that must fail (`it.fails`).
 */
export function erasureContract(target: ErasureContractTarget): void {
  describe(`erasure (${target.name})`, () => {
    for (const one of erasureCases(target)) {
      const register = one.knownFailing === undefined ? it : it.fails;
      register(one.name, one.run);
    }
  });
}
