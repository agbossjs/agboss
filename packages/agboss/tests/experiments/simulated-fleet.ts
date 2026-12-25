import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtApplicationOf, type BuiltApplication } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { replyWith, VirtualClock } from "../../src/testing/index.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { buildOffer } from "../resume/offer-builds.js";
import { seconds } from "../../src/units/index.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** One storage for every build: its name is part of what a build is known by. */
const STORAGE = sqliteTestStorage();

/** One instance of the fleet: of the primary's build or of the canary's, frozen when it crashed. */
interface Pod {
  readonly built: BuiltApplication;
  readonly start: ReturnType<typeof buildOffer>["Start"];
  readonly gate: LeaseGate;
  isFrozen: boolean;
}

/** A root a caller queued: each has an owner of its own, so an erasure is of one tree and its shadows. */
export interface FleetTree {
  readonly executionId: string;
  readonly ownerId: string;
  readonly threadId: string;
  /** The build it was pinned to when it was queued; `undefined` for control. */
  readonly target: string | undefined;
}

/** The salt of both experiments: with the threads' ids it decides which root falls to the canary. */
export const FLEET_SALT = "fleet";

type Side = "primary" | "canary";
const APPROVED = { approved: true, note: "ok" };

/** What a tree is seen at while a person has yet to answer it or an instance to end it. */
export const statusOf = async (
  fleet: SimulatedFleet,
  executionId: string,
): Promise<string | undefined> =>
  (await fleet.stores.records.findByTenantIdAndRunId("default", executionId))?.status;

/**
 * A primary and a canary on one SQLite file and one clock (#1665): a build split sends half of the roots to the canary's build and a
 * mirror copies each into a shadow. Its moves are what a deployment and its callers do, in whatever order a search makes them.
 */
export class SimulatedFleet {
  readonly #folder = mkdtempSync(join(tmpdir(), "agboss-fleet-"));
  readonly clock = new VirtualClock();
  readonly trees: FleetTree[] = [];
  /** The owners whose erasure was asked, and of them the ones it is complete for. */
  readonly erasing = new Set<string>();
  readonly erased = new Set<string>();
  /** The rows of the shadows as they were queued. */
  readonly shadows: QueuedRootExecution[] = [];
  canaryBuild = "";
  readonly #pods: Record<Side, Pod | undefined> = { primary: undefined, canary: undefined };
  readonly #crashed: Pod[] = [];
  #started = 0;
  #splitId = "";

  /** The stores, by any instance that runs. */
  get stores(): BuiltApplication["infrastructure"] {
    return this.#any().built.infrastructure;
  }

  #any(): Pod {
    const pod = this.#pods.primary ?? this.#pods.canary;
    if (pod === undefined) throw new Error("no instance runs");
    return pod;
  }

  async deploy(side: Side): Promise<void> {
    if (this.#pods[side] !== undefined) return;
    // a primary that comes back is a newer build, of a higher rank; the canary is always the same one
    const prompt = side === "canary" ? side : `primary ${String(this.#started)}`;
    const offer = buildOffer({ prompt, storage: STORAGE });
    const book = new ScriptBook();
    const drafts = book.scriptOf("agent:drafter-agent");
    drafts.thenReturnAlways(replyWith(offer.Draft, { text: "a draft" }));
    const gate = new LeaseGate();
    this.#started += 1;
    const built = await builtApplicationOf(
      offer.app,
      {
        processEnv: { AGBOSS_SQLITE_TEST_PATH: join(this.#folder, "fleet.sqlite") },
        gateway: createScriptedGateway(book),
        canary: side === "canary",
      },
      {
        ...{ clock: this.clock, quiet: true, leaseGate: gate, registersBuild: true },
        instanceId: `pod-${String(this.#started)}`,
        ...{ idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS, piiTestKey: TEST_PSEUDONYM_KEY },
      },
    );
    const queue = built.infrastructure.rootQueue;
    // a dead instance claims no root: its next claim waits for good, as its leases do
    const claim = queue.claimNextQueued.bind(queue);
    queue.claimNextQueued = async (...given) => {
      await gate.passed();
      return claim(...given);
    };
    const enqueue = queue.enqueue.bind(queue);
    queue.enqueue = async (root) => {
      const outcome = await enqueue(root);
      if (root.isShadowDryRun === true && outcome.kind === "enqueued") this.shadows.push(root);
      return outcome;
    };
    this.#pods[side] = { built, start: offer.Start, gate, isFrozen: false };
  }

  /**
   * The split and the mirror; both sides run by now, so their builds are known. Their salt is fixed, as the threads' ids are: which
   * root falls to the canary is a part of the seed, not of the run.
   */
  async experiment(): Promise<void> {
    const builds = await this.stores.records.builds.listBuilds("offer-application");
    const [first, second] = [...builds].sort((a, b) => a.buildSequence - b.buildSequence);
    if (first === undefined || second === undefined) throw new Error("both builds ran");
    this.canaryBuild = second.buildId;
    let created = 0;
    const service = new ExperimentService({
      repository: this.stores.experiments,
      now: () => this.clock.now(),
      newId: () => `experiment-${String((created += 1))}`,
      newSalt: () => FLEET_SALT,
      release: (...given) => this.stores.rootQueue.releasePinnedBuildForExperiment(...given),
    });
    const common = { workflow: "offer-workflow", tenantScope: "*" };
    const control = { buildId: first.buildId };
    const buildId = second.buildId;
    const variant = (weightBps: number) => [{ variantId: "v1", buildId, weightBps }];
    const split = await service.create({
      ...{ ...common, name: "split", mode: ExperimentMode.BuildSplit, control },
      variants: variant(5_000),
    });
    this.#splitId = split.experimentId;
    await service.create({
      ...{ ...common, name: "mirror", mode: ExperimentMode.ShadowMirror, control },
      variants: variant(10_000),
    });
  }

  /** Whether the canary's variant was aborted: only then may a root sent to it be given back to control. */
  async isAborted(): Promise<boolean> {
    const split = await this.stores.experiments.find(this.#splitId);
    return split?.variants[0]?.status.startsWith("aborted") ?? false;
  }

  /** The tree a caller queued. */
  async enqueue(): Promise<FleetTree> {
    const pod = this.#any();
    const ownerId = `owner-${String(this.trees.length)}`;
    const input = { item: `a coat of ${ownerId}` } as never;
    const threadId = `thread-${String(this.trees.length)}`;
    const call = { ownerId, threadId };
    const { executionId } = await pod.built.app.enqueue(pod.start, input, call);
    const row = await this.stores.rootQueue.findByTenantIdAndExecutionId("default", executionId);
    const tree = { executionId, threadId, ownerId, target: row?.targetBuildId };
    this.trees.push(tree);
    return tree;
  }

  /** `work`, time passing while it waits: for a lease of a crashed instance, or for a drain. */
  async #whileTimePasses<T>(work: Promise<T>): Promise<T> {
    const at = { isOver: false };
    const over = (): void => {
      at.isOver = true;
    };
    void work.then(over, over);
    for (let second = 0; second < 600 && !at.isOver; second += 1)
      await this.clock.advance(seconds(1));
    if (!at.isOver) throw new Error("a call did not end in ten minutes");
    return work;
  }

  /** A person answers the open approval of a tree at whichever instance the request reaches; whether there was one. */
  async answer(tree: FleetTree, side: Side): Promise<boolean> {
    const open = await this.stores.pausedExecutions.findAllByTenantIdAndRootExecutionId(
      "default",
      tree.executionId,
    );
    const pause = open.find((one) => one.status === PauseStatus.Pending);
    if (pause === undefined || this.erasing.has(tree.ownerId)) return false;
    const { app } = (this.#pods[side] ?? this.#any()).built;
    await this.#whileTimePasses(
      app.resume({ pauseId: pause.pauseId, decision: APPROVED }, { ownerId: tree.ownerId }),
    );
    return true;
  }

  /** The instance freezes with what it runs, and never comes back: another of its build takes its place later. */
  crash(side: Side): void {
    const pod = this.#pods[side];
    if (pod === undefined || this.#pods[side === "primary" ? "canary" : "primary"] === undefined)
      return;
    pod.gate.close();
    pod.isFrozen = true;
    this.#crashed.push(pod);
    this.#pods[side] = undefined;
  }

  /** The erasure of the tree's owner, asked again while it is not complete; whether it is. */
  async erase(tree: FleetTree): Promise<boolean> {
    if (this.erased.has(tree.ownerId)) return true;
    this.erasing.add(tree.ownerId);
    const report = await this.#whileTimePasses(
      this.#any().built.app.eraseData({ ownerId: tree.ownerId }, { undoDrainTimeout: seconds(0) }),
    );
    if (report.status === EraseStatus.Completed) this.erased.add(tree.ownerId);
    return report.status === EraseStatus.Completed;
  }

  async close(): Promise<void> {
    for (const pod of this.#crashed) pod.gate.open();
    for (const pod of [...this.#crashed, ...Object.values(this.#pods)])
      await pod?.built.app.close();
    rmSync(this.#folder, { recursive: true, force: true });
  }
}
