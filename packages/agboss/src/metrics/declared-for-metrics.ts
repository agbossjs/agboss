import type { BreakerReading } from "./model-gauges.js";

/** What the application declares that the provider and channel metrics are bounded by or read (#1612). */
export interface DeclaredForMetrics {
  /** Its models: primary, fallback and those of the active profile; any other string is `other`. */
  readonly models: ReadonlySet<string>;
  /** Its `@Channel` names: any other inbound channel is `unknown`. */
  readonly channels: ReadonlySet<string>;
  /** Its providers' breakers, read from the shared store at collection. */
  readonly breakers: readonly BreakerReading[];
  /** The calls waiting in each provider's queue now. */
  readonly waiting: () => ReadonlyMap<string, number>;
}
