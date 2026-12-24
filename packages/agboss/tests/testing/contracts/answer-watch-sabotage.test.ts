/**
 * #1614: the contract's cases of `watchAnswered` refuse every wrong watch here, each by the case that names its fault, and take
 * the built-in store. The cases run in this process: a case whose signal never comes is one that did not end.
 */
import { describe, expect, it } from "vitest";
import type { ChildExecutionQueueWatch } from "../../../src/infrastructure/child-queue-results.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import type { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import type { AnsweredRoot } from "../../../src/infrastructure/root-wakes.js";
import { TEST_START, VirtualClock } from "../../../src/testing/clock.js";
import { ANSWER_WATCH_CASES } from "../../../src/testing/contracts/paused-execution-answer-watch.cases.js";

type Resolve = PausedExecutionRepository["resolveByTenantIdAndPauseId"];
type OnAnswered = (root: AnsweredRoot) => void;

/** The built-in store, whose watchers a wrong store tells by itself. */
class Telling extends InMemoryPausedExecutionRepository {
  protected readonly listeners = new Set<OnAnswered>();

  override watchAnswered(onAnswered: OnAnswered): Promise<ChildExecutionQueueWatch> {
    this.listeners.add(onAnswered);
    return Promise.resolve({
      close: () => {
        this.listeners.delete(onAnswered);
        return Promise.resolve();
      },
    });
  }

  protected tell(root: AnsweredRoot): void {
    for (const listener of [...this.listeners]) listener(root);
  }
}

class PauseIdSent extends Telling {
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const resolved = await super.resolveByTenantIdAndPauseId(...call);
    if (resolved !== undefined && call[6] === true) {
      const { tenantId, rootExecutionId, pauseId } = resolved;
      const withPause = { tenantId, rootExecutionId, pauseId };
      this.tell(withPause);
    }
    return resolved;
  }
}

class ToldBeforeTheWrite extends Telling {
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const pause = await this.findByTenantIdAndPauseId(call[0], call[1]);
    if (pause !== undefined && call[6] === true)
      this.tell({ tenantId: pause.tenantId, rootExecutionId: pause.rootExecutionId });
    return super.resolveByTenantIdAndPauseId(...call);
  }
}

class ToldForEveryAnswer extends InMemoryPausedExecutionRepository {
  override resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const [tenantId, pauseId, answer, at, recipients, seen] = call;
    return super.resolveByTenantIdAndPauseId(tenantId, pauseId, answer, at, recipients, seen, true);
  }
}

class NeverTold extends Telling {}

class ToldTwice extends Telling {
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const resolved = await super.resolveByTenantIdAndPauseId(...call);
    if (resolved !== undefined && call[6] === true)
      for (const { tenantId, rootExecutionId } of [resolved, resolved])
        this.tell({ tenantId, rootExecutionId });
    return resolved;
  }
}

/** Tells of the execution that paused, a child here, instead of the tree. */
class ChildSent extends Telling {
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const resolved = await super.resolveByTenantIdAndPauseId(...call);
    if (resolved !== undefined && call[6] === true)
      this.tell({ tenantId: resolved.tenantId, rootExecutionId: resolved.executionId });
    return resolved;
  }
}

/** Tells of every tree as the default tenant's. */
class TenantFixed extends Telling {
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const resolved = await super.resolveByTenantIdAndPauseId(...call);
    if (resolved !== undefined && call[6] === true)
      this.tell({ tenantId: "default", rootExecutionId: resolved.rootExecutionId });
    return resolved;
  }
}

class ToldAfterTheClose extends InMemoryPausedExecutionRepository {
  override async watchAnswered(onAnswered: OnAnswered): Promise<ChildExecutionQueueWatch> {
    await super.watchAnswered(onAnswered);
    return { close: () => Promise.resolve() };
  }
}

class OneListenerOnly extends InMemoryPausedExecutionRepository {
  #open: ChildExecutionQueueWatch | undefined;
  override async watchAnswered(onAnswered: OnAnswered): Promise<ChildExecutionQueueWatch> {
    await this.#open?.close();
    this.#open = await super.watchAnswered(onAnswered);
    return this.#open;
  }
}

class ToldOfPolls extends Telling {
  override async resolveOnPollByTenantIdAndPauseId(
    ...call: Parameters<PausedExecutionRepository["resolveOnPollByTenantIdAndPauseId"]>
  ): ReturnType<Resolve> {
    const resolved = await super.resolveOnPollByTenantIdAndPauseId(...call);
    if (resolved !== undefined)
      this.tell({ tenantId: resolved.tenantId, rootExecutionId: resolved.rootExecutionId });
    return resolved;
  }
  override async resolveByTenantIdAndPauseId(...call: Parameters<Resolve>): ReturnType<Resolve> {
    const resolved = await super.resolveByTenantIdAndPauseId(...call);
    if (resolved !== undefined && call[6] === true)
      this.tell({ tenantId: resolved.tenantId, rootExecutionId: resolved.rootExecutionId });
    return resolved;
  }
}

/** Whether the case passes on the store: one that waits for a signal nobody sends has not ended after every turn the store needs. */
async function isPassed(
  run: (typeof ANSWER_WATCH_CASES)[number]["run"],
  store: PausedExecutionRepository,
): Promise<boolean> {
  const clock = new VirtualClock(new Date(TEST_START));
  let isDone = false;
  const ended = run({ clock, first: store, second: store }).then(
    () => (isDone = true),
    () => undefined,
  );
  const turns = async () => {
    for (let turn = 0; turn < 50; turn += 1) await new Promise((next) => setImmediate(next));
  };
  await Promise.race([ended, turns()]);
  return isDone;
}

async function refusedBy(make: () => PausedExecutionRepository): Promise<string[]> {
  const failed: string[] = [];
  for (const { name, run } of ANSWER_WATCH_CASES)
    if (!(await isPassed(run, make()))) failed.push(name.replace(" (#1614)", ""));
  return failed;
}

const ONLY_IDS =
  "an answer recorded on another instance tells the tree's two ids and nothing else, once";
const OWN_TENANT =
  "an answer is told with its own tenant, whose tree may have the id of another tenant's";
const RECORDED = "the answer is recorded when its signal arrives";
const EVERY_WATCH = "every open watch is told, and one that closed is not";
const silent = (what: string): string => `${what} tells the workers nothing`;

describe("the cases of watchAnswered", () => {
  it("take the built-in store", async () => {
    expect(await refusedBy(() => new InMemoryPausedExecutionRepository())).toEqual([]);
  });

  it.each([
    ["sends the pause's id", () => new PauseIdSent(), [ONLY_IDS]],
    [
      "tells before it writes",
      () => new ToldBeforeTheWrite(),
      [
        RECORDED,
        silent("an answer at the deadline"),
        silent("an answer over a pause that changed since"),
        silent("an answer to a pause that is closed"),
      ],
    ],
    [
      "tells of answers the caller continues",
      () => new ToldForEveryAnswer(),
      [silent("an answer the caller continues itself")],
    ],
    [
      "never tells",
      () => new NeverTold(),
      ANSWER_WATCH_CASES.map(({ name }) => name.replace(" (#1614)", "")),
    ],
    ["tells the child's id for the tree's", () => new ChildSent(), [ONLY_IDS]],
    ["tells one tenant for every answer", () => new TenantFixed(), [OWN_TENANT]],
    ["tells twice", () => new ToldTwice(), [ONLY_IDS]],
    ["tells a closed watch", () => new ToldAfterTheClose(), [EVERY_WATCH]],
    ["keeps one watch only", () => new OneListenerOnly(), [EVERY_WATCH]],
    [
      "tells of a poll's answer",
      () => new ToldOfPolls(),
      [silent("an answer its channel's poll found")],
    ],
  ])("refuse a store that %s", async (_what, make, expected) => {
    expect(await refusedBy(make)).toEqual(expect.arrayContaining(expected));
  });
});
