import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import { summarisedForObservers } from "../dto/summary.js";
import type { SummaryScope } from "../dto/summary-value.js";
import { currentFrame } from "../flow/context/frame.js";

/** What an observer sees of a value: its heavy DTO fields summarised under `scope` (#1689), a file's bytes never shown (#899). */
export const shownOf = (data: unknown, scope: SummaryScope): unknown =>
  redactedFilesIn(summarisedForObservers(data, scope));

/** No key: a value is shown with its kind, count and bytes and no digest. */
export const NO_SUMMARY_KEY: SummaryScope = { key: undefined, tenantId: "" };

/**
 * The scope an observer's value is summarised under, read at the call (#1689): the application's summary key and the tenant of the
 * step that makes the call — none outside a step, which binds the digest to no tenant.
 */
export const observerScopeOf = (key: Buffer | undefined) => (): SummaryScope => ({
  key,
  tenantId: currentFrame()?.execution.tenant.tenantId ?? "",
});
