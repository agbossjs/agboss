/**
 * #1897: one real process of `api-parent-processes.test.ts` over a shared SQLite file: `node --import tsx api-parent-process.ts <file> <part>`.
 *   lost    — a worker whose child never ends; the test kills it.
 *   healthy — a worker that finishes what it claims.
 *   parent  — an `Api` instance that runs the parent once the test says so, and reports how it ended.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { createAppWith } from "../../src/application/create-app.js";
import { ExecutionRole } from "../../src/index.js";
import { nextFromParent, report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";

const [file = "", part = ""] = process.argv.slice(2);
process.env.AGBOSS_SQLITE_TEST_PATH = file;
process.env.AGBOSS_SQLITE_TEST_IDEMPOTENCY = "api-parent-idempotency-secret-0123456789";
const { HandlingStart, lost, PatientSqliteApplication } =
  await import("./fixtures/lost-other-worker.workflow.js");

lost.isLong = part === "lost";
const role = part === "parent" ? ExecutionRole.Api : ExecutionRole.Worker;
const app = await createAppWith(PatientSqliteApplication, {
  registersBuild: true,
  processEnv: process.env,
  role,
});
const stop = nextFromParent();
await report({ ready: true });

if (part === "parent") {
  await stop;
  const out = await execute(app, HandlingStart, { name: "a", delay: 0, outcome: "ok" });
  await report({ status: out.status, finish: out.finish?.name, ran: lost.ran });
} else {
  // the test stops a healthy worker only once the child is done, and kills the lost one after this message
  while (!lost.ran.includes("long")) await sleep(20);
  await report({ atWork: true });
  await stop;
  await report({ ran: lost.ran });
}
await app.close().catch(() => undefined);
process.exit(0);
