import type { ExecutionOutput } from "../app/types.js";
import type { ReassignPauseRequest } from "../app/reassign-types.js";
import type { ChannelPollOutcome } from "../channels/channel-outcome.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import { nameOf } from "../components/name-of.js";
import type { EvalPauseOptions } from "../eval/suite/pauses.js";
import type { PauseOutputOf } from "../flow/generated-types.js";
import { Timeout, type Milliseconds, type WorkingDuration } from "../units/index.js";
import { CardActs } from "./channel-simulator-acts.js";
import { CardBook } from "./channel-simulator-book.js";
import { recordOf } from "./channel-simulator-caller.js";
import {
  isSimulatedChannel,
  markedChannelOf,
  simulatedClassOf,
  targetOfChannel,
  type ChannelSimulatorForOptions,
} from "./channel-simulator-class.js";
import {
  simulatedCardsOf,
  type CardRef,
  type CardState,
  type SimulatedCard,
} from "./channel-simulator-cards.js";
import { SimulatorWaits } from "./channel-simulator-waits.js";
import type { VirtualClock } from "./clock.js";
import { TestFailure } from "./errors.js";
import type { TestApp } from "./test-app.js";

export type { ChannelSimulatorForOptions } from "./channel-simulator-class.js";

/**
 * The `$0` channel of a test (#1622): the application's own `@Channel` classes, replaced by ones that
 * keep the cards they are sent in memory — with the decorator metadata of the real one (`name`, `target`,
 * `ttl`, `pollInterval` …) and none of its `deps`, so a vendor client is never built — while the pause
 * engine, the target's `@WorkingCalendar` and `remindBefore`, the `VirtualClock`'s sweeps, the
 * `@ChannelInterpreter` and `permitAnswer` are the real ones.
 */
export class ChannelSimulator {
  readonly #book: CardBook;
  readonly #waits: SimulatorWaits;
  readonly #classes = new Map<Class, Class>();
  readonly #targets = new Map<string, Class>();
  readonly #acts: CardActs;

  /** The simulator of one test, on its clock: `testWith` makes it, a test takes it from `channelSimulator`. */
  constructor(clock: VirtualClock) {
    this.#book = new CardBook(clock);
    this.#waits = new SimulatorWaits(clock);
    this.#acts = new CardActs(
      this.#book,
      this.#waits,
      this.#targets,
      () => this.#classes.size > 0,
      (target) => this.openCardFor(target),
    );
  }

  /**
   * A `@Channel` class of its own that serves `target`, to list in `services`: `services:
   * [ChannelSimulator.for(RefundApproval, { ttl })]`. The target's `timeout`, `remindBefore` and
   * `calendar` stay the target's own.
   */
  static for(target: Class, options: ChannelSimulatorForOptions = {}): Class {
    return markedChannelOf(target, options);
  }

  /** Whether `cls` is a class `ChannelSimulator.for` made. */
  static isSimulated(cls: unknown): boolean {
    return isSimulatedChannel(cls);
  }

  /** Makes the actions of the simulator act on this test's app. */
  bind(app: () => TestApp): void {
    this.#acts.bind(app);
  }

  /** The class that stands for `channel` — a real `@Channel` class, or one `for` made — in this test. */
  simulate(channel: Class): Class {
    const known = this.#classes.get(channel);
    if (known !== undefined) return known;
    const target = targetOfChannel(channel);
    const made = simulatedClassOf(this.#book, channel);
    this.#targets.set(nameOf(target), target);
    this.#classes.set(channel, made);
    return made;
  }

  /** Every card posted, in creation order, as it stands now. */
  get cards(): readonly SimulatedCard[] {
    return simulatedCardsOf(this.#book.cards);
  }

  /** The cards that are open and whose buttons work. */
  get openCards(): readonly SimulatedCard[] {
    return this.cards.filter((card) => card.open && card.buttonsEnabled);
  }

  /** The latest open card of `target`; `test.no-open-pause` when there is none. */
  openCardFor<const TTarget extends Class>(target: TTarget): SimulatedCard<InstanceType<TTarget>> {
    this.#acts.assertEnabled();
    const name = nameOf(target);
    const found = this.openCards.findLast((card) => card.target === name);
    if (found === undefined) {
      const posted = this.cards.map(
        (card) => `${card.cardId} (${card.target}, ${card.status ?? "open"})`,
      );
      throw new TestFailure({
        code: "test.no-open-pause",
        message: `no open card of ${name}: ${posted.join(", ") || "none was posted"}`,
      });
    }
    return found;
  }

  /** Every card of `target`, open or not, in creation order. */
  cardsFor<const TTarget extends Class>(
    target: TTarget,
  ): readonly SimulatedCard<InstanceType<TTarget>>[] {
    this.#acts.assertEnabled();
    const name = nameOf(target);
    return this.cards.filter((card) => card.target === name);
  }

  /** Clicks a decision button of an open card: `app.resume` with the actor; `test.simulated-card-closed` for a closed or replaced card. */
  decide<const TTarget extends Class>(
    target: TTarget,
    decision: PauseOutputOf<InstanceType<TTarget>>,
    options?: EvalPauseOptions,
  ): Promise<ExecutionOutput>;
  /** The same for a card the simulator gave: its decision is typed by the card's own target. */
  decide<TTarget>(
    card: SimulatedCard<TTarget>,
    decision: PauseOutputOf<TTarget>,
    options?: EvalPauseOptions,
  ): Promise<ExecutionOutput>;
  async decide(
    target: CardRef<Class>,
    decision: unknown,
    options: EvalPauseOptions = {},
  ): Promise<ExecutionOutput> {
    return await this.#acts.resume(this.#acts.clickable(target), { decision }, options);
  }

  /** A free-text reply on an open card: read by the target's real `@ChannelInterpreter`, the actor checked by its `permitAnswer`. */
  async reply<const TTarget extends Class>(
    target: CardRef<TTarget>,
    text: string,
    options: EvalPauseOptions = {},
  ): Promise<ExecutionOutput> {
    return await this.#acts.resume(this.#acts.clickable(target), { reply: text }, options);
  }

  /** What the runtime's next `poll` of the channel of `target` returns. */
  enqueuePoll<const TTarget extends Class>(
    target: TTarget,
    outcome: ChannelPollOutcome<InstanceType<TTarget>>,
  ): void {
    this.#book.queuePoll(nameOf(target), outcome as ChannelPollOutcome<unknown>);
  }

  /**
   * `app.reassignPause`, then the notices settled: the old card's buttons are off (or, in place, its
   * assignees changed). Returns the card that carries the pause now.
   */
  async reassign<const TTarget extends Class>(
    target: CardRef<TTarget>,
    request: Omit<ReassignPauseRequest, "pauseId"> & { readonly actor?: PauseActor | undefined },
  ): Promise<SimulatedCard<InstanceType<TTarget>>> {
    const card = this.#acts.clickable(target);
    const { actor, channel, ...rest } = request;
    const before = this.#book.count(card, "reassigned");
    // the pause engine knows a channel by the class its container made: the simulated one
    const named =
      channel === undefined
        ? {}
        : {
            channel:
              typeof channel === "string" ? channel : (this.#classes.get(channel) ?? channel),
          };
    await this.#acts.call(card, "reassignPause", { ...rest, ...named }, actor);
    await this.#waits.until(
      () => !card.open || this.#book.count(card, "reassigned") > before,
      `the reassignment of ${card.cardId} to be told to its channel`,
    );
    const moved = this.#book.cards.findLast((one) => one.replacesPauseId === card.pauseId);
    return this.#snapshot(moved ?? card);
  }

  /** `app.setPauseTimeout`, then `onPauseTimeoutChanged` settled on the card; `null` takes the deadline away. */
  async setTimeout<const TTarget extends Class>(
    target: CardRef<TTarget>,
    ttl: Milliseconds | WorkingDuration | null,
    options: { readonly actor?: PauseActor | undefined } = {},
  ): Promise<SimulatedCard<InstanceType<TTarget>>> {
    const card = this.#acts.clickable(target);
    const before = this.#book.count(card, "timeoutChanged");
    await this.#acts.call(card, "setPauseTimeout", { timeout: ttl ?? Timeout.None }, options.actor);
    await this.#waits.until(
      () => this.#book.count(card, "timeoutChanged") > before,
      `the new deadline of ${card.cardId} to be told to its channel`,
    );
    return this.#snapshot(card);
  }

  /** Advances the `VirtualClock` to the card's reminder instant (the target's `remindBefore`, in its calendar) and the sweeps, until `onPauseExpiring` is told. */
  async advanceToReminder<const TTarget extends Class>(
    target: CardRef<TTarget>,
  ): Promise<SimulatedCard<InstanceType<TTarget>>> {
    const card = this.#acts.clickable(target);
    const remindAt = (await recordOf(this.#acts.appOf(), card.pauseId))?.remindAt;
    if (remindAt === undefined)
      throw new TestFailure({
        code: "test.simulated-no-deadline",
        message: `${card.cardId} has no reminder due: its target sets no remindBefore, or it was told already`,
      });
    const before = this.#book.count(card, "expiring");
    await this.#waits.advanceTo(remindAt);
    await this.#waits.ticksUntil(
      () => this.#book.count(card, "expiring") > before,
      `the reminder of ${card.cardId}`,
    );
    return this.#snapshot(card);
  }

  /** Advances the `VirtualClock` past the card's deadline and the expiry sweeps, until the pause is closed and told. */
  async advancePastDeadline<const TTarget extends Class>(
    target: CardRef<TTarget>,
  ): Promise<SimulatedCard<InstanceType<TTarget>>> {
    const card = this.#acts.clickable(target);
    const expiresAt =
      (await recordOf(this.#acts.appOf(), card.pauseId))?.expiresAt ?? card.expiresAt;
    if (expiresAt === undefined)
      throw new TestFailure({
        code: "test.simulated-no-deadline",
        message: `${card.cardId} has no deadline: it waits for ever`,
      });
    await this.#waits.advanceTo(expiresAt);
    await this.#waits.ticksUntil(() => !card.open, `the expiry of ${card.cardId}`);
    return this.#snapshot(card);
  }

  #snapshot<TTarget extends Class>(card: CardState): SimulatedCard<InstanceType<TTarget>> {
    return simulatedCardsOf([card])[0] as SimulatedCard<InstanceType<TTarget>>;
  }
}
