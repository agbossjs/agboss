/**
 * #1624 AC1: the classes a reassignment's names stand for: a target of the pause's workflow, a channel of any of its
 * targets; a class is itself; a name the workflow has none of is `PauseError.IncompatibleTarget` naming it — also
 * for a workflow that declares no pause target at all.
 */
import { describe, expect, it } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { namedClassesOf } from "../../src/app/pause-reassign-names.js";

const TierTwo = class TierTwo {
  readonly kind = "target";
};
const TierTwoChannel = class TierTwoChannel {
  readonly kind = "channel";
};

const channel = { name: "tier-two-sap-channel", cls: TierTwoChannel };
const target = {
  name: "tier-two-external-task",
  cls: TierTwo,
  channels: new Map([["c", channel]]),
};

/** The deps of a workflow `wf` with these targets (none: the workflow declares no pause target). */
const depsOf = (targets: readonly (typeof target)[] | undefined) =>
  ({ config: { name: "wf" }, graph: { nodes: new Map() }, targets }) as never;
const pause = { workflow: "wf", tenantId: "default", pauseId: "p-1" } as never;

describe("namedClassesOf", () => {
  it("a name is the class of the target or the channel that has it", () => {
    expect(
      namedClassesOf(depsOf([target]), pause, { target: target.name, channel: channel.name }),
    ).toEqual({ target: TierTwo, channel: TierTwoChannel });
  });

  it("a class is itself, nothing asked is nothing", () => {
    expect(
      namedClassesOf(depsOf([target]), pause, { target: TierTwo, channel: TierTwoChannel }),
    ).toEqual({
      target: TierTwo,
      channel: TierTwoChannel,
    });
    expect(namedClassesOf(depsOf([target]), pause, {})).toEqual({
      target: undefined,
      channel: undefined,
    });
  });

  it("a name the workflow has none of is IncompatibleTarget naming it", () => {
    const unknownTarget = () => namedClassesOf(depsOf([target]), pause, { target: "no-such-task" });
    const unknownChannel = () =>
      namedClassesOf(depsOf([target]), pause, { channel: "no-such-channel" });

    expect(unknownTarget).toThrow(PauseError.IncompatibleTarget);
    expect(unknownTarget).toThrow(
      'the target "no-such-task" is not one of this workflow\'s targets',
    );
    expect(unknownChannel).toThrow(
      'the channel "no-such-channel" is not one of this workflow\'s channels',
    );
  });

  it("a workflow that declares no pause target has none to name", () => {
    expect(() => namedClassesOf(depsOf(undefined), pause, { target: "x" })).toThrow(
      PauseError.IncompatibleTarget,
    );
    expect(() => namedClassesOf(depsOf(undefined), pause, { channel: "x" })).toThrow(
      PauseError.IncompatibleTarget,
    );
  });
});
