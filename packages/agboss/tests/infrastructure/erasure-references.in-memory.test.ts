/**
 * #1867: the in-memory stores run the external reference's cases of the erasure contract. They have no raw rows, so what the
 * stores give back — pauses, notices, the answer log, the history, the waiting run — is read as rows.
 */
import { describe, it } from "vitest";
import { erasureReferenceCases } from "../../src/testing/contracts/erasure-reference-cases.js";
import { SUBJECTS, type RawRow } from "../../src/testing/contracts/erasure-data.js";
import { ALL_KEYS } from "../../src/testing/contracts/paused-execution-data.js";
import { peeker } from "../../src/testing/contracts/paused-execution-mailboxes.js";
import { inMemoryBackend, type ActorBackend } from "../app/erase-actor.fixture.js";

const rowsOf = (collection: string, values: readonly unknown[]): RawRow[] =>
  values.map((value) => ({ collection, cells: { value: JSON.stringify(value) } }));

async function readBack(
  { pauses, records, history }: ActorBackend,
  peek: ReturnType<typeof peeker>,
): Promise<readonly RawRow[]> {
  const found: RawRow[] = rowsOf("pause_notices", await peek([...ALL_KEYS, "audit"]));
  for (const { tenantId, threadId, rootExecutionId } of SUBJECTS)
    found.push(
      ...rowsOf(
        "pauses",
        await pauses.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId),
      ),
      ...rowsOf(
        "pause_answers",
        await records.findPauseAnswersByTenantIdAndRootExecutionId(tenantId, rootExecutionId),
      ),
      ...rowsOf(
        "execution_history",
        await history.findAllByTenantIdAndThreadId(tenantId, threadId),
      ),
    );
  return found;
}

describe("the external reference of an erased actor's pauses, in memory", () => {
  const cases = erasureReferenceCases({
    name: "in memory",
    world: () => {
      const backend = inMemoryBackend();
      const peek = peeker(backend.pauses);
      const { leases, pauses, history, records } = backend;
      return {
        stores: { leases, pausedExecutions: pauses, executionHistory: history, records },
        rawRows: () => readBack(backend, peek),
      };
    },
  });
  it.each(cases.map(({ name, run }) => [name, run] as const))("%s", async (_name, run) => {
    await run();
  });
});
