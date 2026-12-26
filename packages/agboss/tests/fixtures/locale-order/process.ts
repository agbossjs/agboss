/**
 * One process of the frozen application under the locale it was started with (#1757); its last line is what it saw, as JSON.
 *
 *     seal <file>               seals a build and writes where it is
 *     start <file>              starts from the sealed build
 *     pause <database>          starts an execution and leaves it paused
 *     answer <database> <pause> answers it
 */
import { readFileSync, writeFileSync } from "node:fs";
import { applicationOf } from "../../../src/application/assemble.js";
import { builtApplicationOf } from "../../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../../src/application/idempotency-key.js";
import { describedDataOf } from "../../../src/describe/describe-data.js";
import { SqliteDriver } from "../../../src/index.js";
import { checkBuildAtStart } from "../../../src/manifest/start-check.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { hours } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { builtDirectory } from "../../manifest/fixture.js";
import { localeOrderApplication } from "./application.js";

const [, , mode, file = "", arg = ""] = process.argv;

async function sealedOrStarted(): Promise<object> {
  const assembled = await applicationOf(localeOrderApplication().app);
  const data = describedDataOf(assembled, "base");
  const hashes = {
    snapshotHash: data.snapshotHash,
    configHashes: data.workflows.map((one) => one.configHash),
  };
  if (mode === "seal") {
    const { directory, pin } = await builtDirectory(assembled);
    writeFileSync(file, JSON.stringify({ directory, pin }));
    return hashes;
  }
  const built = JSON.parse(readFileSync(file, "utf8")) as {
    readonly directory: string;
    readonly pin: NodeJS.ProcessEnv;
  };
  const started = await checkBuildAtStart({
    assembled,
    env: { AGBOSS_MANIFEST_PATH: `${built.directory}/agboss.manifest.json`, ...built.pin },
    entry: `${built.directory}/dist/main.js`,
  }).catch((error: unknown) => ({ status: String(error) }));
  return { ...hashes, start: started.status };
}

async function pod(): Promise<object> {
  @DatabaseStorage({
    driver: SqliteDriver({ path: file }),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class PodStorage {}
  const frozen = localeOrderApplication({ storage: PodStorage });
  const { app, infrastructure } = await builtApplicationOf(
    frozen.app,
    { processEnv: {}, gateway: createScriptedGateway(new ScriptBook()) },
    {
      registersBuild: true,
      quiet: true,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  const start = arg === "PickStart" ? frozen.PickStart : frozen.NotesStart;
  const output =
    mode === "pause"
      ? await execute(app, start, { topic: "t" })
      : await app.resume({ pauseId: arg, decision: { approved: true } });
  const build = await infrastructure.records.builds.executionBuild("default", output.executionId);
  await app.close();
  return { status: output.status, pauseId: output.pending[0]?.pauseId, build: build?.latest };
}

const seen = mode === "seal" || mode === "start" ? await sealedOrStarted() : await pod();
const { locale } = new Intl.Collator().resolvedOptions();
process.stdout.write(`\n${JSON.stringify({ locale, ...seen })}\n`);
