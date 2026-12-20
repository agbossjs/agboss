/**
 * #1571 AC1: the ask for a missing required input is opt-in and merged field by field (`@Workflow` over `@Application`
 * over the defaults, `ask: false` turning an inherited ask off), and `agboss check` refuses one that names no channel,
 * a channel that is no listed `@Channel` of `HoldMissingInputTask`, or a wait shorter than a second.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import { resolvedAskMissingInput, type HoldPolicy } from "../../src/application/hold-policy.js";
import { holdPolicyViolations } from "../../src/flow/analyse/rules/hold-policy-rules.js";
import {
  Channel,
  ChannelOutcome,
  HoldEscalationNotice,
  HoldMissingInputTask,
  HoldReason,
} from "../../src/index.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";

@Channel({ name: "ops-ask-channel", target: HoldMissingInputTask, ttl: days(1) })
class OpsChannel {
  send(): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({ name: "pager-ask-channel", target: HoldEscalationNotice, ttl: days(1) })
class PagerChannel {
  send(): Promise<ChannelOutcome<typeof HoldEscalationNotice>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

const key = HoldReason.RequiredInputMissing;
const policy = (ask: unknown): HoldPolicy => ({ [key]: { ask } }) as HoldPolicy;

describe("#1571: the ask of a workflow, merged field by field", () => {
  it("is off by default", () => {
    expect(resolvedAskMissingInput(undefined, undefined)).toEqual({
      enabled: false,
      channel: undefined,
      assignees: [],
      timeout: undefined,
    });
  });

  it("a channel turns it on; assignees and timeout come with it", () => {
    const ask = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"], timeout: minutes(30) }),
      undefined,
    );

    expect(ask).toEqual({
      enabled: true,
      channel: OpsChannel,
      assignees: ["ops"],
      timeout: minutes(30),
    });
  });

  it("a workflow's fields win over the application's, the rest is inherited", () => {
    const ask = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"] }),
      policy({ timeout: hours(1) }),
    );

    expect(ask).toMatchObject({
      enabled: true,
      channel: OpsChannel,
      assignees: ["ops"],
      timeout: hours(1),
    });
  });

  it("ask: false of a workflow turns an inherited ask off, ask: true with no channel asks nobody", () => {
    expect(resolvedAskMissingInput(policy({ channel: OpsChannel }), policy(false)).enabled).toBe(
      false,
    );
    expect(resolvedAskMissingInput(policy(true), undefined).enabled).toBe(false);
    expect(
      resolvedAskMissingInput(policy({ channel: OpsChannel, enabled: false }), undefined).enabled,
    ).toBe(false);
  });
});

const problemsOf = (options: Partial<ApplicationOptions>): string[] =>
  holdPolicyViolations({
    name: "ask-rule-application",
    workflows: [],
    providers: [OpsChannel, PagerChannel],
    ...options,
  } as ApplicationOptions).map((found) => `[${found.code}] ${found.message}`);

describe("#1571 AC1: [hold-policy.invalid-channel] and [hold-policy.invalid-duration] of the ask", () => {
  it("a listed channel of HoldMissingInputTask and a positive wait are fine", () => {
    expect(
      problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: minutes(30) }) }),
    ).toEqual([]);
  });

  it("an ask that is on with no channel is refused", () => {
    const found = problemsOf({ holdPolicy: policy(true) });

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[hold-policy.invalid-channel]");
    expect(found[0]).toContain("ask is on but names no channel");
  });

  it("a channel of another target, or one that is not listed, is refused", () => {
    const wrong = problemsOf({ holdPolicy: policy({ channel: PagerChannel }) });
    const unlisted = problemsOf({ holdPolicy: policy({ channel: OpsChannel }), providers: [] });

    expect(wrong[0]).toContain("is no @Channel({ target: HoldMissingInputTask })");
    expect(unlisted[0]).toContain("is not listed in @Application({ channels })");
  });

  it("a wait shorter than a second is refused, once", () => {
    const found = problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: 10 }) });

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[hold-policy.invalid-duration]");
    expect(found[0]).toContain("required-input-missing.ask.timeout");
    expect(
      problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: seconds(1) }) }),
    ).toEqual([]);
  });
});
