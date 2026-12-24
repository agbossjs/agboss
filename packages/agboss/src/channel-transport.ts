/**
 * `@agboss/core/channel-transport` — what a channel transport package (`@agboss/slack`, `@agboss/telegram`,
 * `@agboss/github`) needs of the framework besides its public entries.
 *
 * Not for applications and not for operators' tools: `findChannelPauses` gives a message's reference as it is stored,
 * where `app.listPauses` masks it. The `agboss/no-internal-import` rule of `@agboss/core/eslint` refuses this entry in
 * a project. No semver promise before 1.0: a package pins the `@agboss/core` it was tested with.
 */
export {
  ANSWER_RETRY_FOR,
  assertTakesChannelAnswers,
  channelRefusalOf,
  ChannelRefusalReason,
  type ChannelAnswerAge,
  type ChannelRefusal,
} from "./app/channel-answers.js";
export {
  findChannelPauses,
  type ChannelPause,
  type ChannelPauseQuery,
} from "./app/channel-pauses.js";
export { verifiedActor } from "./channels/verified-actor.js";
