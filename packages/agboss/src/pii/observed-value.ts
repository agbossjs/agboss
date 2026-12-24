import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import { summarisedForObservers } from "../dto/summary.js";
import { observerReading, type ObserverReading } from "../dto/observer-reading.js";
import type { SummaryScope } from "../dto/summary-value.js";
import { workTenantId } from "../flow/context/tenant-scope.js";
import { NO_SHAPES, type SensitiveShapes } from "./sensitive-shapes.js";

/**
 * What an observer sees of a value: its heavy DTO fields summarised under `scope` (#1689), the `sensitive` fields of a workflow's DTOs
 * (`shapes`) and of any hydrated one masked, a file's bytes never shown (#899).
 */
export const shownOf = (
  data: unknown,
  scope: SummaryScope,
  shapes: SensitiveShapes = NO_SHAPES,
  reading: ObserverReading = observerReading(),
): unknown =>
  redactedFilesIn(
    shapes.hiddenIn(summarisedForObservers(data, scope, reading.summary), reading.shapes),
    reading.files,
  );

/** What is stored of a value a run reads back: as `shownOf`, its `sensitive` fields kept. */
export const storedOf = (
  data: unknown,
  scope: SummaryScope,
  { summary, files }: ObserverReading = observerReading(),
): unknown => redactedFilesIn(summarisedForObservers(data, scope, summary), files);

/**
 * The scope an observer's value is summarised under, read at the call (#1689): the application's summary key and the tenant of the
 * work at hand, the same one its tokens are bound to — none for the application's own, which binds the digest to no tenant.
 */
export const observerScopeOf = (key: Buffer | undefined) => (): SummaryScope => ({
  key,
  tenantId: workTenantId(),
});
