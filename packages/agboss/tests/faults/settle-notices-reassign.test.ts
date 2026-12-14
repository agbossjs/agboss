import { describe, expect, it } from "vitest";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history.repository.js";
import { pauseKeyOf } from "../../src/infrastructure/pause-record.js";
import type { NoticeFacts } from "../../src/testing/faults/invariants/pause-notices.js";
import { untold } from "../../src/testing/faults/settle-notices.js";

/**
 * #1598 — the run's wait for notices asks what the invariant `notices-once-each-in-order` expects:
 * a reassignment's replacement is told `reassigned` in place of `opened`, the replaced pause is not told
 * `closed`. Asked `opened` and `closed` of both, the wait of scenario 28 never ended before its deadline
 * (24 s at scale 10, 240 s on a real clock).
 */
describe("#1598: the wait for notices after a reassignment", () => {
  const oldKey = pauseKeyOf("default", "old");
  const newKey = pauseKeyOf("default", "new");
  const notice = (key: string, name: string) => ({
    pod: "b",
    type: "pause-notice",
    pauseKey: key,
    notice: name,
    deliveryId: `${key}:${name}`,
  });
  const runOf = (heard: readonly (readonly [string, string])[]): NoticeFacts => ({
    records: [
      {
        executionId: "root",
        tenantId: "default",
        status: ExecutionHistoryStatus.Finished,
        pauses: [{ pauseId: "old" }, { pauseId: "new" }],
      },
    ],
    events: [
      { pod: "b", type: "pause-sent", pauseKey: newKey, replacesKey: oldKey },
      ...heard.map(([key, name]) => notice(key, name)),
    ],
  });

  it("is ended once the replaced pause was told opened, the replacement reassigned and closed", () => {
    const run = runOf([
      [oldKey, "opened"],
      [newKey, "reassigned"],
      [newKey, "closed"],
    ]);
    expect(untold(run)).toEqual([]);
  });

  it.each([
    [
      "the replacement's closed",
      [
        [oldKey, "opened"],
        [newKey, "reassigned"],
      ],
      [newKey],
    ],
    [
      "the replaced pause's opened",
      [
        [newKey, "reassigned"],
        [newKey, "closed"],
      ],
      [oldKey],
    ],
    [
      "the replacement's reassigned",
      [
        [oldKey, "opened"],
        [newKey, "closed"],
      ],
      [newKey],
    ],
  ] as const)("still waits while %s is not told", (_name, heard, waiting) => {
    expect(untold(runOf(heard))).toEqual(waiting);
  });
});
