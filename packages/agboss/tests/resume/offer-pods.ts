import { builtApplicationOf, type BuiltApplication } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { replyWith, VirtualClock } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

export const APPROVED = { approved: true, note: "ok" };

/** One instance: its application and the stores it shares with the others. */
export interface Pod extends Pick<BuiltApplication["infrastructure"], "records" | "rootQueue"> {
  readonly app: BuiltApplication["app"];
  readonly start: ReturnType<typeof buildOffer>["Start"];
  readonly pauses: BuiltApplication["infrastructure"]["pausedExecutions"];
}

/** The instances of the offer application a test deploys beside each other: one database, one clock (#1665). */
export class OfferPods {
  readonly clock = new VirtualClock();
  readonly #database = new InMemoryDatabase();
  readonly #open: BuiltApplication[] = [];

  constructor() {
    resetSharedDatabase();
  }

  async deploy(options: OfferOptions, canary: boolean): Promise<Pod> {
    const offer = buildOffer({ ...options, durable: true });
    const book = new ScriptBook();
    book.scriptOf("agent:drafter-agent").thenReturn(replyWith(offer.Draft, { text: "a draft" }));
    const instanceId = `pod-${String(this.#open.length + 1)}`;
    const built = await builtApplicationOf(
      offer.app,
      { processEnv: {}, gateway: createScriptedGateway(book), canary },
      {
        ...{
          database: this.#database,
          clock: this.clock,
          quiet: true,
          instanceId,
          registersBuild: true,
        },
        ...{ idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS, piiTestKey: TEST_PSEUDONYM_KEY },
      },
    );
    this.#open.push(built);
    const { records, rootQueue, pausedExecutions: pauses } = built.infrastructure;
    return { app: built.app, start: offer.Start, records, rootQueue, pauses };
  }

  /** Lets the sweeps of every instance pass `count` times. */
  async swept(count: number): Promise<void> {
    for (let at = 0; at < count; at += 1) await this.clock.advance(SWEEP_EVERY);
  }

  async close(): Promise<void> {
    for (const one of this.#open.splice(0)) await one.app.close();
  }
}

/** The build that took the tree last; `undefined` for a tree no build took yet. */
export const buildOf = async (pod: Pod, executionId: string): Promise<string | undefined> =>
  (await pod.records.builds.executionBuild("default", executionId))?.latest.buildId;

export const statusOf = async (pod: Pod, executionId: string): Promise<string | undefined> =>
  (await pod.records.findByTenantIdAndRunId("default", executionId))?.status;
