/** #1609: a rollup store whose column for the phase is too narrow for a full pause name, and cuts it. */
import type {
  ReflectionAnomalySample,
  ReflectionRollupDelta,
  ReflectionRunPhase,
} from "../../../src/infrastructure/reflection-rollup-types.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { reflectionRollupContract } from "../../../src/testing/contracts/index.js";
import { inMemoryReflection } from "../../infrastructure/contracts/reflection-targets.js";

class ShortPhaseRepository extends InMemoryReflectionRollupRepository {
  override recordRunDelta(
    delta: ReflectionRollupDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    const runPhase = delta.runPhase.slice(0, 64) as ReflectionRunPhase;
    return super.recordRunDelta({ ...delta, runPhase }, anomaly);
  }
}

reflectionRollupContract({
  ...inMemoryReflection(({ database }) => new ShortPhaseRepository(database)),
  name: "a phase of 64 characters",
});
