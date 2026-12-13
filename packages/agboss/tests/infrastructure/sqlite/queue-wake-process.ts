/**
 * #1555: one waiting application instance of N on one SQLite file, as a process of its own:
 * `node --import tsx queue-wake-process.ts <path> <instance> <mode>`. It opens the connection and the
 * child queue, reports `ready` once its claimer waits, and then claims whatever it is told is
 * queued, reporting `claimed:<executionId>` per child (IPC, #1128, never stdout):
 *
 * - `watch`: claims on the store's wake-up only — no sweep at all, so a claim proves the wake;
 * - `lost`: the same watch, every wake-up dropped, and the claimers' sweep (a short one here) only;
 * - `idle`: the watch only, on an empty queue: on `measure` it reports its CPU time over a quiet window.
 */
import { nextFromParent, report } from "../../helpers/child-channel.js";
import { createContainer } from "../../../src/components/container/container.js";
import type { Token } from "../../../src/components/injection.js";
import { DATABASE_SETTINGS } from "../../../src/storage/settings.js";
import {
  ApplicationContext,
  applicationContextOf,
} from "../../../src/flow/context/application-context.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { ms } from "../../../src/units/index.js";

const [path = "", instanceId = "", mode = "watch"] = process.argv.slice(2);
const SWEEP = ms(300);

const application = applicationContextOf({
  name: "queue-wake",
  version: "1.0.0",
  instanceId,
  startedAt: new Date(0),
  profiles: ["test"],
});
const container = createContainer({
  modules: [],
  core: new Map<Token, unknown>([
    [ApplicationContext, application],
    [DATABASE_SETTINGS, { kind: "sqlite", path }],
  ]),
});
const connection = container.get(SqliteConnection);
if (!(connection instanceof SqliteConnection)) throw new Error("not a SqliteConnection");
const queue = new SqliteChildExecutionQueueRepository(connection, systemClock, application);

/** Claims every queued child there is, reporting each. */
async function claimAll(): Promise<void> {
  for (;;) {
    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    if (claimed === undefined) return;
    await report(`claimed:${claimed.executionId}`);
  }
}

let claiming: Promise<void> = Promise.resolve();
/** A look at the queue, one at a time as the claimers do. */
const look = (): void => {
  claiming = claiming.then(claimAll);
};

const watch = await queue.watchQueued(mode === "lost" ? () => undefined : look);
if (mode === "lost") {
  void (async () => {
    for (;;) {
      await systemClock.sleep(SWEEP);
      look();
    }
  })();
}
// as the claimers: the watch opens, then the first look
look();
await report("ready");
const first = await nextFromParent();
if (first === "measure") {
  const before = process.cpuUsage();
  // a timer that keeps the process alive: the watch's own is not one, by design
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const used = process.cpuUsage(before);
  await report(`cpu:${String(used.user + used.system)}`);
}
await claiming;
await watch.close();
process.exit(0);
