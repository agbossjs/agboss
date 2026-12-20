/**
 * #1571 AC1: the ask for a missing required input is opt-in and merged field by field (`@Workflow` over `@Application`
 * over the defaults, `ask: false` turning an inherited ask off), and `agboss check` refuses one that names no channel,
 * a channel that is no listed `@Channel` of `HoldMissingInputTask`, or a wait shorter than a second.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import {
  AskLevel,
  resolvedAskMissingInput,
  type HoldPolicy,
} from "../../src/application/hold-policy.js";
import { askChannelIgnoredWarnings } from "../../src/application/start-log.js";
import { describedHoldAskOf, holdAskLine } from "../../src/describe/hold-ask.js";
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

describe("#1571 Q2: a level that names a channel turns the ask on there; the more specific level wins", () => {
  it("the application says ask: false, the workflow names a channel: on", () => {
    const ask = resolvedAskMissingInput(policy(false), policy({ channel: OpsChannel }));

    expect(ask).toMatchObject({ enabled: true, channel: OpsChannel });
    expect(ask.channelIgnoredAt).toBeUndefined();
  });

  it("the application names a channel, the workflow says ask: false: off — ask: false is { enabled: false }", () => {
    const flag = resolvedAskMissingInput(policy({ channel: OpsChannel }), policy(false));
    const object = resolvedAskMissingInput(
      policy({ channel: OpsChannel }),
      policy({ enabled: false }),
    );

    expect(flag).toEqual(object);
    expect(flag.enabled).toBe(false);
  });

  it("a level that says enabled: false beside a channel: off wins there, and the level is named", () => {
    const own = resolvedAskMissingInput(undefined, policy({ channel: OpsChannel, enabled: false }));
    const inherited = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      undefined,
    );
    // a workflow that turns it on again wins over the application's contradiction
    const over = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      policy({ enabled: true }),
    );

    expect(own).toMatchObject({ enabled: false, channelIgnoredAt: [AskLevel.Workflow] });
    expect(inherited).toMatchObject({ enabled: false, channelIgnoredAt: [AskLevel.Application] });
    expect(over).toMatchObject({ enabled: true, channelIgnoredAt: [AskLevel.Application] });
  });

  it("[ask.channel-ignored] warns once per level: the application's once, a workflow's by its name", () => {
    const workflowOf = (name: string, holdPolicy: HoldPolicy | undefined) =>
      ({
        config: { name },
        askMissingInput: resolvedAskMissingInput(
          policy({ channel: OpsChannel, enabled: false }),
          holdPolicy,
        ),
      }) as never;

    const warnings = askChannelIgnoredWarnings([
      workflowOf("a-workflow", undefined),
      workflowOf("b-workflow", policy({ channel: OpsChannel, enabled: false })),
    ]);

    expect(warnings.map((one) => one.code)).toEqual(["ask.channel-ignored", "ask.channel-ignored"]);
    expect(warnings[0]?.message).toContain("the application's holdPolicy");
    expect(warnings[1]?.message).toContain("b-workflow: holdPolicy");
    expect(askChannelIgnoredWarnings([{ askMissingInput: undefined } as never])).toEqual([]);
  });

  it("agboss describe tells the resolved ask: on with its channel, assignees and wait, off, or ignored", () => {
    const on = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"], timeout: minutes(30) }),
      undefined,
    );
    const ignored = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      undefined,
    );

    expect(describedHoldAskOf(on)).toEqual({
      enabled: true,
      channel: "ops-ask-channel",
      assignees: ["ops"],
      timeout: minutes(30),
    });
    expect(holdAskLine(on)).toBe(
      "hold ask: on via ops-ask-channel · assignees ops · timeout 30 min",
    );
    expect(describedHoldAskOf(undefined)).toEqual({ enabled: false, assignees: [] });
    expect(holdAskLine(undefined)).toBe("hold ask: off");
    expect(holdAskLine(ignored)).toBe(
      "hold ask: off (channel ignored at application: enabled: false)",
    );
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
