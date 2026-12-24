import { expect } from "vitest";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { allOf, idsOf, recordOf } from "./execution-history-data.js";
import {
  actionCallsOf,
  childOf,
  transcriptsOf,
  withCallsOf,
} from "./execution-history-calls-data.js";
import { toolCallsOf } from "./tool-calls-data.js";
import type { ChildExecutionRecord } from "../../flow/runtime/child-records.js";
import { nulCaseName, NUL_TEXT } from "./nul-text.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** Past the end of the heavy record. */
const AFTER = new Date("2026-01-05T12:00:00.000Z");

/** The fields #1586 added to a child's record. */
const NEW_CHILD_FIELDS = ["scope", "outdatedValues", "actionCalls", "a2aCalls", "fileTranscripts"];

/** A child as 0.1.3 kept it: none of the fields #1586 added, at any depth. */
const legacyChildOf = (child: ChildExecutionRecord): ChildExecutionRecord => ({
  ...(Object.fromEntries(
    Object.entries(child).filter(([field]) => !NEW_CHILD_FIELDS.includes(field)),
  ) as ChildExecutionRecord),
  children: child.children.map(legacyChildOf),
});

/**
 * What #1586 added to a kept execution: the action calls, the A2A calls and the file transcriptions of the root, and the
 * scope, the action calls, the A2A calls and the transcriptions of a child. Each field round-trips through a store that
 * keeps JSON — what `save` is given, `findBy…` and `query` give back, equal —, a record 0.1.3 kept (no such field) reads
 * back with none, not an empty list (a shadow replay tells the two apart), and a payload compaction strips them all.
 */
export const HISTORY_CALLS_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "#1586 AC3: action calls (succeeded, oneOf variant, void, failed, timed out), A2A calls (every operation, succeeded and failed), file transcriptions and a nested child's scope and calls read back equal",
    run: async ({ first, second }: Instances): Promise<void> => {
      const record = withCallsOf("e1", "where is order 7?");

      await first.save(record);

      expect(await second.findByTenantIdAndExecutionId("acme", "e1")).toEqual(record);
      expect(await second.findAllByExecutionId("e1")).toEqual([record]);
      expect(await second.findAllByTenantIdAndThreadId("acme", "thread-1")).toEqual([record]);
      expect(await allOf(second)).toEqual([record]);
    },
  },
  {
    name: "#1923: tool calls with no output (failed, timed out, invalid, refused, blocked, declined) of the root and of a child read back equal, an output that is null as null",
    run: async ({ first, second }: Instances): Promise<void> => {
      const toolCalls = toolCallsOf("the desk is closed");
      const record = recordOf("e1", { toolCalls, children: [{ ...childOf("x"), toolCalls }] });

      await first.save(record);

      const kept = await second.findByTenantIdAndExecutionId("acme", "e1");
      expect(kept).toEqual(record);
      expect(kept?.toolCalls.at(-1)?.output).toBeNull();
      expect(await allOf(second)).toEqual([record]);
    },
  },
  {
    name: nulCaseName("action calls, A2A calls, file transcriptions and a child's calls (#1586)"),
    run: async ({ first, second }: Instances): Promise<void> => {
      const record = withCallsOf("e1", NUL_TEXT);

      await first.save(record);

      expect(await second.findByTenantIdAndExecutionId("acme", "e1")).toEqual(record);
    },
  },
  {
    name: "#1586 AC3: a record 0.1.3 kept (none of the new fields) reads back with none of them, not an empty list or map; a second save adds them",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1"));
      await first.save(recordOf("e2"));

      const legacy = await second.findByTenantIdAndExecutionId("acme", "e2");
      expect(legacy).toBeDefined();
      for (const field of ["actionCalls", "a2aCalls", "fileTranscripts"])
        expect(legacy && field in legacy, field).toBe(false);
      await first.save(withCallsOf("e2", "later"));
      const kept = await second.findByTenantIdAndExecutionId("acme", "e2");
      expect(kept?.actionCalls).toHaveLength(5);
      expect(idsOf(await allOf(second))).toEqual(["e1", "e2"]);
    },
  },
  {
    name: "#1586 AC3: a child kept without the new fields reads back without them (a 0.1.3 child keeps no scope: a replay misses, fail closed)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e2", { children: [legacyChildOf(childOf("x"))] }));

      const kept = (await second.findByTenantIdAndExecutionId("acme", "e2"))?.children[0];
      expect(kept).toBeDefined();
      for (const field of NEW_CHILD_FIELDS) expect(kept && field in kept, field).toBe(false);
      expect(kept?.children[0] && "scope" in kept.children[0]).toBe(false);
    },
  },
  {
    name: "#1586 AC3: compactPayloadsBefore strips the action calls, the A2A calls and the file transcriptions, a compacted record keeps the minimal shape",
    run: async ({ first, second }: Instances): Promise<void> => {
      const heavy = recordOf("f1", {
        input: { text: "where is order 7?" },
        output: { text: "in the depot" },
        actionCalls: actionCallsOf("x").slice(0, 1),
        a2aCalls: [],
        fileTranscripts: transcriptsOf("a parcel label"),
      });
      await first.save(heavy);

      expect(await second.compactPayloadsBefore(AFTER)).toBe(1);

      const kept = await first.findByTenantIdAndExecutionId("acme", "f1");
      expect(kept).toEqual({
        ...recordOf("f1"),
        input: null,
        contexts: { tenant: {}, execution: {} },
        payloadCompacted: true,
      });
      for (const field of ["actionCalls", "a2aCalls", "fileTranscripts", "output"])
        expect(kept && field in kept, field).toBe(false);
    },
  },
];
