/**
 * #1758: what the modules of a build directory of `isolated-fork-attested.test.ts` run, as real processes. `main.mjs` there calls
 * `runAttested` with the application of its own `app.mjs`; `seal.mjs` seals the directory it is in.
 */
import { createApp } from "../../src/index.js";
import { applicationOf } from "../../src/application/assemble.js";
import type { Class } from "../../src/components/injection.js";
import { nextFromParent, report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";
import { sealedDirectory } from "../manifest/fixture.js";
import { AttestedRootWorkflowStart } from "./fixtures/isolated-attested.application.js";

/** Seals `directory` as the build of `application`; reports what an operator pins. */
export async function sealAttested(application: Class, directory: string): Promise<void> {
  const { pin } = await sealedDirectory(await applicationOf(application), directory);
  await report({ pin });
  process.exit(0);
}

/** Starts `application` the public way, waits for the test's word, runs the root workflow once and reports how it ended. */
export async function runAttested(application: Class): Promise<void> {
  const app = await createApp(application);
  await report({ started: true });
  await nextFromParent();
  const ended = await execute(app, AttestedRootWorkflowStart, { text: "go" });
  await report({ status: ended.status, health: JSON.stringify(await app.checkReadiness()) });
  await app.close();
  process.exit(0);
}
