import { beforeEach, describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { SNAPSHOT_FORMAT_VERSION } from "../../src/resume/resume-snapshot.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { answerOf, execute } from "../helpers/flow.js";
import { collect, instanceMeter } from "../metrics/support/metric-reader.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 (decision 51): an execution whose snapshot is of a format this build does not read is left to a newer build —
 * neither continued nor held — and `agboss.instance.resume.skipped_newer_format` counts each one, whatever the log's
 * throttle says.
 */

const NAME = "agboss.instance.resume.skipped_newer_format";
let database = new InMemoryDatabase();
let pods = 0;

async function deploy(options: OfferOptions = {}, meter = instanceMeter()) {
  const offer = buildOffer({ ...options, durable: true });
  const book = new ScriptBook();
  book
    .scriptOf("agent:drafter-agent")
    .thenReturn(
      replyWith(offer.Draft, { text: "a draft" }),
      replyWith(offer.Draft, { text: "a draft" }),
    );
  pods += 1;
  const built = await builtApplicationOf(
    offer.app,
    {
      processEnv: {},
      gateway: createScriptedGateway(book),
      meterProvider: meter.provider,
      // no background claimer: the count is of the answers asked, not of the queues' own looks at a newer snapshot (#1614)
      role: ExecutionRole.Api,
    },
    {
      registersBuild: true,
      database,
      quiet: true,
      instanceId: `pod-${String(pods)}`,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  return { built, start: offer.Start, meter };
}

beforeEach(() => {
  database = new InMemoryDatabase();
  resetSharedDatabase();
});

describe("agboss.instance.resume.skipped_newer_format", () => {
  it("counts each answer left to a newer build; an answer of a build that reads the format is not counted", async () => {
    const { built: first, start } = await deploy();
    const paused = await execute(first.app, start, { item: "a coat" });
    const records = first.infrastructure.records;
    await first.app.close();
    await records.builds.registerBuild({
      application: "offer-application",
      buildId: "build-future",
      snapshotHash: "future",
      snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION + 1,
      payload: "{}",
      workflowConfigs: {},
    });
    await records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: paused.executionId,
      application: "offer-application",
      build: { buildId: "build-future", snapshotHash: "future", buildSequence: 1 },
    });
    const { built: edited, meter } = await deploy({ prompt: "Draft the offer, politely." });
    expect((await collect(meter)).get(NAME)).toBeUndefined();

    const asked = () => edited.app.resume(answerOf(paused, { approved: true, note: "ok" }));
    await expect(asked()).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    await expect(asked()).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);

    expect((await collect(meter)).get(NAME)?.points).toEqual([{ attributes: {}, value: 2 }]);
    await edited.app.close();
  });
});
