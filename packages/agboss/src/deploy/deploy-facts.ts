import type { AssembledApplication } from "../application/assemble.js";
import { storageDriverOf } from "../storage/storage-driver.js";
import type { DeployFacts } from "./deploy-model.js";

/** The pool of an instance when the driver's settings say nothing. */
export const DEFAULT_POOL_SIZE = 10;

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

/** What the assembled application declares that its manifests must agree with (#1617). */
export function deployFactsOf(assembled: AssembledApplication): DeployFacts {
  const driver = storageDriverOf(assembled.storage?.database?.meta.driver);
  const settings = driver?.settings;
  return {
    applicationName: assembled.name,
    applicationVersion: assembled.version,
    shutdownTimeoutMs: assembled.shutdownTimeout,
    maxConcurrentSteps: assembled.maxConcurrentSteps,
    scaleToZero: assembled.deployment.scaleToZero,
    backend: driver?.backend,
    poolSize:
      positiveInteger(settings?.["poolSize"]) ??
      positiveInteger(settings?.["max"]) ??
      DEFAULT_POOL_SIZE,
  };
}
