/** #1356: the lease store's reads of a tree's marks are served ahead of a hold, so a long `runOnce` never starves them. */
import { describe, expect, it } from "vitest";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const tree = { tenantId: "default", rootExecutionId: "root-1" };

type Reader = (leases: SqliteExecutionLeaseRepository) => Promise<unknown>;

describe("#1356: the reads served ahead of an open hold", () => {
  it.each<[string, Reader, unknown]>([
    ["isCancelRequested", (leases) => leases.isCancelRequested(tree), false],
    ["stopOf", (leases) => leases.stopOf(tree), undefined],
    [
      "markedOf",
      (leases) => leases.markedOf(tree),
      expect.objectContaining({ isCancelRequested: false }) as unknown,
    ],
    ["pauseOf", (leases) => leases.pauseOf(tree), expect.any(Object) as unknown],
  ])("%s answers inside the hold, before it ends", async (_name, read, expected) => {
    const clock = new VirtualClock();
    const connection = connectionTo(temporarySqlitePath());
    const leases = new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(clock),
      applicationContextOf({
        name: "priority",
        version: "1.0.0",
        instanceId: "instance-a",
        startedAt: clock.now(),
        profiles: ["test"],
      }),
    );
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = connection.held(async () => {
      await open;
    });
    await turn();

    const settled: unknown[] = [];
    const answer = read(leases).then((value) => {
      settled.push(value);
      return value;
    });
    await turn();
    await turn();
    // answered while the hold is still open
    expect(settled).toHaveLength(1);
    release();
    await hold;
    expect(await answer).toEqual(expected);
  });
});
