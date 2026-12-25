import { builtApplicationOf } from "../../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../../src/application/idempotency-key.js";
import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../../helpers/shared-infrastructure.js";
import { localeOrderApplication, type LocaleOrderApplication } from "./application.js";

/** An instance of the frozen application and what a test starts it by. */
interface Deployed extends Omit<LocaleOrderApplication, "app"> {
  readonly app: Awaited<ReturnType<typeof builtApplicationOf>>["app"];
}

/** One instance of the frozen application over the shared stores and `database`. */
export async function deployed(database: InMemoryDatabase, instanceId: string): Promise<Deployed> {
  const frozen = localeOrderApplication({
    providers: [
      SharedCheckpointSaver,
      SharedPausedExecutionRepository,
      SharedExecutionRecordRepository,
    ],
  });
  const built = await builtApplicationOf(
    frozen.app,
    { processEnv: {}, gateway: createScriptedGateway(new ScriptBook()) },
    {
      registersBuild: true,
      database,
      quiet: true,
      instanceId,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  return { ...frozen, app: built.app };
}
