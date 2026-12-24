import { verifiedActor } from "../channels/verified-actor.js";
import type { ExecutionOutput } from "../app/types.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import type { EvalPauseOptions } from "../eval/suite/pauses.js";
import type { CardBook } from "./channel-simulator-book.js";
import { callerOf } from "./channel-simulator-caller.js";
import type { CardRef, CardState, SimulatedCard } from "./channel-simulator-cards.js";
import type { SimulatorWaits } from "./channel-simulator-waits.js";
import { TestFailure } from "./errors.js";
import type { TestApp } from "./test-app.js";

/** How a simulated answer is given: by whom, and the groups the simulated channel verified them in. */
export interface SimulatedAnswerOptions extends EvalPauseOptions {
  /** What a real channel would have verified (a chat, a team): a pause for `{ group }` takes the answer of its member. */
  readonly groups?: readonly string[] | undefined;
}

const actorOf = ({ actor, groups }: SimulatedAnswerOptions): PauseActor | undefined =>
  actor === undefined || groups === undefined ? actor : verifiedActor(actor, { groups });

/**
 * What a simulator does to a card (#1622): finds the one a test named, refuses one whose buttons are
 * off, and makes the app's pause call for it as its target's respondent asks.
 */
export class CardActs {
  #app: (() => TestApp) | undefined;

  constructor(
    private readonly book: CardBook,
    private readonly waits: SimulatorWaits,
    private readonly targets: ReadonlyMap<string, Class>,
    private readonly isEnabled: () => boolean,
    private readonly openCardFor: (target: Class) => SimulatedCard,
  ) {}

  bind(app: () => TestApp): void {
    this.#app = app;
  }

  assertEnabled(): void {
    if (!this.isEnabled())
      throw new TestFailure({
        code: "test.channel-simulator-not-enabled",
        message:
          "no channel is simulated: pass { simulateChannels: true } to testWith, or list ChannelSimulator.for(Target) in its services",
      });
  }

  appOf(): TestApp {
    const app = this.#app?.();
    if (app === undefined)
      throw new TestFailure({
        code: "test.channel-simulator-not-enabled",
        message:
          "the channel simulator acts on the test's app: take it from the channelSimulator fixture",
      });
    return app;
  }

  /** The state of the card a test named: a target's latest open card, or the card's current state, which must be clickable. */
  clickable<TTarget extends Class>(ref: CardRef<TTarget>): CardState {
    this.assertEnabled();
    const named = typeof ref === "function" ? this.openCardFor(ref) : ref;
    const state = this.book.cards.find((one) => one.cardId === named.cardId);
    if (state === undefined)
      throw new TestFailure({
        code: "test.no-open-pause",
        message: `${named.cardId} is not a card of this test's simulator`,
      });
    if (!state.open || !state.buttonsEnabled)
      throw new TestFailure({
        code: "test.simulated-card-closed",
        message: `[test.simulated-card-closed] ${state.cardId} of ${state.target} is ${state.status ?? "closed"}: its buttons do not work any more`,
      });
    return state;
  }

  /** One of the app's pause calls on the card's pause, for the caller its target's respondent asks. */
  async call(
    card: CardState,
    method: "reassignPause" | "setPauseTimeout" | "resume",
    request: object,
    actor: PauseActor | undefined,
  ): Promise<unknown> {
    const app = this.appOf();
    const caller = await callerOf(app, card.pauseId, this.targets.get(card.target), actor);
    return await (Reflect.apply(app[method], app, [
      { pauseId: card.pauseId, ...request },
      caller,
    ]) as Promise<unknown>);
  }

  async resume(
    card: CardState,
    answer: { readonly decision: unknown } | { readonly reply: string },
    options: SimulatedAnswerOptions,
  ): Promise<ExecutionOutput> {
    const output = (await this.call(card, "resume", answer, actorOf(options))) as ExecutionOutput;
    await this.waits.settle();
    return output;
  }
}
