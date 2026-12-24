import { ownStoreError } from "../cloud/secret-request.js";
import { timeoutOn } from "../infrastructure/clock.js";
import { untilAborted } from "../models/calls/per-attempt.js";
import { secretFetchFailedError } from "./environment-rules.js";
import type { Group } from "./secret-groups.js";
import { unusableText, valueOfPayload, withoutLineEnd } from "./secret-payload.js";
import type { SecretBinding, SecretRotationOptions, SecretValueLease } from "./secret-runtime.js";

/** One fetch of a group of secrets (#1619): bounded in time whatever the store does, and its values read together or not at all. */

/** What the store gives for the group, or its failure once it took longer than the group allows or the application closed. */
export async function leaseOf(
  group: Group,
  { provider, secretId, version, versionId }: SecretBinding,
  { clock, fetch }: SecretRotationOptions,
  stop: AbortSignal,
): Promise<SecretValueLease> {
  const { timeout } = group;
  const timer =
    timeout === undefined
      ? undefined
      : timeoutOn(clock, timeout, () =>
          ownStoreError({
            message: `${provider.describes} did not answer within ${String(timeout)} ms`,
          }),
        );
  const signal = timer === undefined ? stop : AbortSignal.any([stop, timer.signal]);
  try {
    const asked = provider.resolve({ secretId, version, versionId }, { fetch, clock, signal });
    return await untilAborted(asked, signal);
  } finally {
    timer?.release();
  }
}

/** The values of an answer, put in their cells together; one no binding can read refuses the lot. */
export function take(group: Group, lease: SecretValueLease): void {
  const values = group.cells.map((cell) => {
    const { jsonKey, provider, isSealing } = cell.binding;
    const given = valueOfPayload(lease.value, jsonKey, provider.defaultJsonKey) ?? "";
    const value = isSealing === true ? given : withoutLineEnd(given);
    if (value === "") throw secretFetchFailedError(unusableText(cell.binding));
    return { cell, value };
  });
  // stored data is sealed under the value of the start: another one is another key, whoever's refusal fetched it
  for (const { cell, value } of values)
    if (cell.binding.isSealing !== true || cell.value === "") cell.value = value;
  // a ttl that is no positive number is no lease at all
  group.ttl =
    lease.ttl !== undefined && Number.isFinite(lease.ttl) && lease.ttl > 0 ? lease.ttl : undefined;
}
