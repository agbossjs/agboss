import { AsyncLocalStorage } from "node:async_hooks";
import { ApplicationContext } from "../../../src/index.js";
import { inOwnChildSignals } from "../../../src/flow/runtime/remote/remote-child-signals.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import type { TestLeases, VirtualClock } from "../../../src/testing/index.js";
import type { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import { seconds } from "../../../src/units/index.js";
import type { ItemDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../../helpers/flow.js";
import { settle } from "../fixtures/fence-takeover.js";
import {
  resetWorld,
  siblingOf,
  world,
  type Attempt,
  type Tree,
} from "../fixtures/lost-effects-search.workflow.js";

/**
 * #1850 — one random life of one random tree: payments that go through or are refused, branches that fail, a cancel, one or two
 * instances lost, a refund the provider refuses, at random moments of the test's clock. Then everything still open is ended,
 * every hold is lifted once its names are read, and the tree must be over.
 */

export interface Fixtures {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly leases: TestLeases;
  /** Whether the instances share the hints of one process: a claim an instance was lost in then keeps the others off its child. */
  readonly isOneProcess: boolean;
}

/** Runs a call as one of its instance's process: what it starts wakes, and is woken by, that process alone. */
type InProcess = <T>(call: () => T) => T;

/** The instance ready, in a process of its own. */
const readyAlone = (app: TestApp): Promise<InProcess> =>
  inOwnChildSignals(async () => {
    await app.ready();
    return AsyncLocalStorage.snapshot();
  });

/** What one life left. */
export interface Trial {
  readonly story: readonly string[];
  readonly status: string;
  /** What the holds of the tree named, one line per effect: the execution and the action. */
  readonly named: ReadonlySet<string>;
  /** The joins a branch of which failed: whatever was paid below them is given up. */
  readonly failed: ReadonlySet<string>;
}

const THREAD = "t-lost-effects";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };
const OVER = ["finished", "failed", "cancelled"];
const ROUNDS_MAX = 80;

export const nameOf = (executionId: string | undefined, action: string): string =>
  `${executionId ?? "?"} ${action}`;

class Life {
  readonly story: string[] = [];
  readonly named = new Set<string>();
  readonly #lost = new Set<TestApp>();
  readonly #failed = new Set<string>();
  readonly #refused = new Set<Attempt>();
  #isCancelled = false;

  constructor(
    private readonly rng: FuzzRng,
    private readonly tree: Tree,
    private readonly at: Fixtures,
    private readonly inProcessOf: (app: TestApp) => InProcess,
  ) {}

  /**
   * The joins that gave their branches up: the flow went on another way after them, a branch beside a payment failed, or the
   * payment itself — its last attempt says how its step ended, unless an instance was lost before it stored that.
   */
  get failed(): ReadonlySet<string> {
    const last = new Map(world.attempts.map((attempt) => [attempt.key, attempt]));
    const refused = [...last.values()].filter((attempt) => this.#refused.has(attempt));
    const under = refused.map(({ action }) =>
      this.tree.payments.find((one) => one.action === action),
    );
    const joins = under.flatMap((payment) => payment?.under.at(-1) ?? []);
    return new Set([...world.excused, ...this.#failed, ...joins]);
  }

  tell(what: string): void {
    this.story.push(`${this.at.clock.now().toISOString().slice(14, 19)} ${what}`);
  }

  /** An instance that was not lost. */
  live(): TestApp {
    return this.rng.pick(this.at.apps.filter((app) => !this.#lost.has(app)));
  }

  async pass(least: number, most: number): Promise<void> {
    await this.at.clock.advance(seconds(this.rng.int(least, most)));
    await settle();
  }

  end(attempt: Attempt, isPaid: boolean): void {
    if (!isPaid) {
      this.#refused.add(attempt);
      this.tell(`${attempt.action} is refused`);
    }
    attempt.end(isPaid);
  }

  endOne(paid: number): void {
    const open = world.attempts.filter((attempt) => !attempt.isOver);
    if (open.length === 0) return;
    const attempt = this.rng.pick(open);
    this.end(attempt, this.rng.next() < paid);
  }

  decideOne(fails: number): void {
    const joins = new Set(this.tree.payments.flatMap(({ under }) => under));
    const open = [...joins].filter((join) => !this.#decided.has(join));
    if (open.length === 0) return;
    const join = this.rng.pick(open);
    const isFailing = this.rng.next() < fails;
    this.#decided.add(join);
    if (isFailing) this.#failed.add(join);
    this.tell(`${join} ${isFailing ? "fails" : "goes well"}`);
    siblingOf(join).decide(isFailing);
  }
  readonly #decided = new Set<string>();

  lose(): void {
    if (this.#lost.size === 2) return;
    const app = this.live();
    this.#lost.add(app);
    this.tell(`${app.get(ApplicationContext).instanceId} is lost`);
    this.at.leases.freeze(app);
  }

  cancel(): void {
    if (this.#isCancelled) return;
    this.#isCancelled = true;
    this.tell("cancelled");
    const app = this.live();
    void this.inProcessOf(app)(() => app.cancel(THREAD)).catch(() => undefined);
  }

  async act(): Promise<void> {
    const draw = this.rng.next();
    if (draw < 0.4) return this.pass(1, 12);
    if (draw < 0.65) this.endOne(0.85);
    else if (draw < 0.8) this.decideOne(0.6);
    else if (draw < 0.9) this.lose();
    else if (draw < 0.94) this.cancel();
    else if (draw < 0.97) {
      world.isRefundRefused = !world.isRefundRefused;
      this.tell(`refunds ${world.isRefundRefused ? "refused" : "taken"}`);
    }
    await settle();
  }

  /** The names of the tree's hold, read before it is lifted; whether there was one. */
  async #lifted(app: TestApp): Promise<boolean> {
    const { items } = await app.listHeld({ threadId: THREAD });
    if (items.length === 0) return false;
    for (const { unknownEffects = [] } of items)
      for (const { name, executionId } of unknownEffects) this.named.add(nameOf(executionId, name));
    this.tell(`held: ${[...this.named].join(", ")}; lifted`);
    await this.inProcessOf(app)(() => app.liftHold({ threadId: THREAD }));
    return true;
  }

  /** Until the tree is over: what is open is ended, a hold is read and lifted. */
  async over(): Promise<string> {
    const app = this.live();
    let status = "none";
    for (let round = 0; round < ROUNDS_MAX; round += 1) {
      status = (await app.getStatusHistory(THREAD)).at(-1)?.toStatus ?? "none";
      if (OVER.includes(status)) break;
      if (!(await this.#lifted(app))) {
        this.endOne(0.85);
        this.decideOne(0.6);
      }
      await this.pass(8, 12);
    }
    this.tell(status);
    // whatever a lost process still does happens now: the provider was paid all the same
    for (const { under } of this.tree.payments)
      for (const join of under) siblingOf(join).decide(false);
    for (let round = 0; round < 3; round += 1) {
      for (const attempt of world.attempts.filter(({ isOver }) => !isOver)) this.end(attempt, true);
      await this.pass(10, 10);
    }
    return status;
  }
}

export async function trialOf(rng: FuzzRng, tree: Tree, fixtures: Fixtures): Promise<Trial> {
  const aborts = rng.fork("aborts");
  const processes = new Map<TestApp, InProcess>();
  const inProcessOf = (app: TestApp): InProcess => processes.get(app) ?? ((call) => call());
  const life = new Life(rng, tree, fixtures, inProcessOf);
  resetWorld(
    () => aborts.next() < 0.5,
    (what) => {
      life.tell(what);
    },
  );
  for (const app of fixtures.apps)
    if (fixtures.isOneProcess) await app.ready();
    else processes.set(app, await readyAlone(app));
  life.tell(tree.text);
  const first = rng.pick(fixtures.apps);
  void inProcessOf(first)(() => execute(first, tree.start, ITEM, { threadId: THREAD })).catch(
    () => undefined,
  );
  await life.pass(1, 1);
  for (let step = rng.int(6, 25); step > 0; step -= 1) await life.act();
  const status = await life.over();
  return { story: life.story, status, named: life.named, failed: life.failed };
}
