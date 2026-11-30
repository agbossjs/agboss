/**
 * #1356 (shard `assembly-rules`): what the targets' rules say in each corner — a working day count at its bounds,
 * a reminder against a timeout of another unit, a hook that tightens the timeout, a calendar that cannot reach,
 * an anonymous class named in a message, a selector and an escalation by their exact text and nodes.
 */
import { describe, expect, it } from "vitest";
import {
  channelRuleViolations,
  isNotShorter,
  isPauseTimeout,
  isRemindBefore,
} from "../../src/channels/channel-rules.js";
import type { ChannelUse } from "../../src/channels/discovery.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import type { Class } from "../../src/components/injection.js";
import { ExternalTask, ToolApproval } from "../../src/channels/pause-targets.js";
import {
  Channel,
  ChannelSelector,
  PauseRespondent,
  WorkingCalendar,
  WorkingWeek,
  Weekday,
} from "../../src/index.js";
import { days, hours, seconds, workDays, workingHours } from "../../src/units/index.js";
import { MAX_SPAN_DAYS } from "../../src/units/working-time.js";
import { PurchaseQuestionDto, SpendingLimitAnswerDto } from "../flow/fixtures/questions.fixture.js";

const untypedTask = ExternalTask as (options: object) => (cls: Class) => Class;
const untypedApproval = ToolApproval as (options: object) => (cls: Class) => Class;
const untypedChannel = Channel as (options: object) => (cls: Class) => Class;
const untypedSelector = ChannelSelector as (options: object) => (cls: Class) => Class;

function taskWith(name: string, extra: Record<string, unknown> = {}, cls?: Class): Class {
  class SomeExternalTask {
    readonly mark = "task";
  }
  return untypedTask({
    name,
    description: "d",
    input: PurchaseQuestionDto,
    output: SpendingLimitAnswerDto,
    respondent: PauseRespondent.Owner,
    timeout: days(1),
    ...extra,
  })(cls ?? SomeExternalTask);
}

const useOf = (target: Class, isQuestion = true): ChannelUse => ({
  tool: "ask-tool",
  toolInput: PurchaseQuestionDto,
  target,
  workflow: "w-workflow",
  ...(isQuestion ? { isQuestion: true as const } : {}),
});

const rows = (uses: ChannelUse[], providers: Class[] = []) =>
  channelRuleViolations(uses, [{ owner: "x-application", providers }], ComponentOptions.none).map(
    ({ code, message, nodes }) => ({ code, message, nodes }),
  );

/** Working days of any amount, as a hand-built one may carry. */
const daysOf = (amount: number) => ({ ...workDays(1), amount });

/** A class with no name, as a function expression gives one. */
const anonymous = (): Class =>
  [
    class {
      readonly anonymous = true;
    },
  ][0] as Class;

describe("#1356: a working day count is a positive number up to the span's limit", () => {
  it("accepts one day to MAX_SPAN_DAYS and refuses 0, a negative, one past it and no number", () => {
    expect(isPauseTimeout(workDays(1))).toBe(true);
    expect(isPauseTimeout(workDays(MAX_SPAN_DAYS))).toBe(true);
    expect(isPauseTimeout(daysOf(MAX_SPAN_DAYS + 1))).toBe(false);
    expect(isPauseTimeout(daysOf(0))).toBe(false);
    expect(isPauseTimeout(daysOf(-1))).toBe(false);
    expect(isPauseTimeout(daysOf(Number.NaN))).toBe(false);
    expect(isPauseTimeout(daysOf(Number.POSITIVE_INFINITY))).toBe(false);
    expect(isRemindBefore(daysOf(0.5))).toBe(true);
    expect(isRemindBefore(daysOf(MAX_SPAN_DAYS + 1))).toBe(false);
    expect(isRemindBefore(daysOf(0))).toBe(false);
  });
});

describe("#1356: a reminder is not shorter than its deadline, unit against unit", () => {
  it("compares only a plain span with a plain one and a working one with working time of its unit", () => {
    expect(isNotShorter(seconds(2), seconds(1))).toBe(true);
    expect(isNotShorter(seconds(1), seconds(2))).toBe(false);
    expect(isNotShorter(workingHours(2), workingHours(1))).toBe(true);
    expect(isNotShorter(workingHours(1), workingHours(2))).toBe(false);
    expect(isNotShorter(workingHours(2), seconds(1))).toBe(false);
    expect(isNotShorter(seconds(2), workingHours(1))).toBe(false);
    expect(isNotShorter(workDays(2), workingHours(1))).toBe(false);
    expect(isNotShorter(workingHours(2), workDays(1))).toBe(false);
    expect(isNotShorter(seconds(2), undefined)).toBe(false);
    expect(isNotShorter(seconds(2), "1")).toBe(false);
    expect(isNotShorter(seconds(2), null)).toBe(false);
    expect(isNotShorter(workingHours(2), "1")).toBe(false);
    expect(isNotShorter(workingHours(1), null)).toBe(false);
  });
});

describe("#1356: a tool names its approval", () => {
  it("a tool whose approval is no pause target is named, a question's is not asked", () => {
    const plain = anonymous();
    expect(rows([useOf(plain, false)])).toEqual([
      {
        code: "channel.wrong-tool",
        message:
          "tool ask-tool names (anonymous class) as its approval, which is no @ToolApproval — name a @ToolApproval class",
        nodes: ["ask-tool"],
      },
    ]);
    expect(rows([useOf(plain, true)])).toEqual([]);
  });
});

describe("#1356: the timing of a target", () => {
  it("a hook that resolves the timeout excuses a reminder not shorter than it; none does not", () => {
    class Resolving {
      resolveTimeout(): number {
        return 1;
      }
    }
    const withHook = taskWith(
      "hook-external-task",
      { timeout: hours(1), remindBefore: hours(1) },
      Resolving,
    );
    expect(rows([useOf(withHook)])).toEqual([]);
    const without = taskWith("late-external-task", { timeout: hours(1), remindBefore: hours(1) });
    expect(rows([useOf(without)]).map((one) => one.code)).toEqual(["pause.remind-before-invalid"]);
  });

  it("a hook beside a reminder that is itself invalid still names it", () => {
    class Resolving {
      resolveTimeout(): number {
        return 1;
      }
    }
    const target = taskWith("zero-external-task", { remindBefore: 0 }, Resolving);
    expect(rows([useOf(target)]).map((one) => one.code)).toEqual(["pause.remind-before-invalid"]);
  });

  it("names a working reminder before a plain timeout by its exact text", () => {
    const target = taskWith("mixed-external-task", {
      timeout: hours(4),
      remindBefore: workingHours(1),
    });
    expect(rows([useOf(target)])).toEqual([
      {
        code: "pause.remind-before-working-without-working-timeout",
        message:
          "pause target mixed-external-task: timeout is plain time but remindBefore is working time — a calendar cannot subtract: give timeout in workMin / workHours / workDays, or remindBefore in plain time",
        nodes: ["mixed-external-task"],
      },
      {
        code: "calendar.required-for-working-duration",
        message:
          "pause target mixed-external-task: working time needs a calendar — set calendar on it (a @WorkingCalendar class), or use plain durations (min, hours, days)",
        nodes: ["mixed-external-task"],
      },
    ]);
  });

  it("a plain reminder before a working timeout is no mix", () => {
    const target = taskWith("plain-external-task", {
      timeout: workingHours(8),
      remindBefore: hours(1),
    });
    expect(rows([useOf(target)]).map((one) => one.code)).toEqual([
      "calendar.required-for-working-duration",
    ]);
  });

  it("a working span a declared week cannot reach in 25 years is named, one it reaches or a class calendar is not", () => {
    const sparse = {
      timeZone: "UTC",
      days: [Weekday.Monday],
      hours: [{ from: "09:00", to: "10:00" }],
    };
    @WorkingCalendar({ name: "sparse-working-calendar", week: sparse })
    class Sparse {}
    @WorkingCalendar({ name: "custom-working-calendar" })
    class Custom {
      addWorkingTime(): Date {
        return new Date(0);
      }
    }
    const far = taskWith("far-external-task", { timeout: workingHours(1400), calendar: Sparse });
    expect(rows([useOf(far)], [Sparse])).toEqual([
      {
        code: "working-calendar.invalid",
        message:
          "far-external-task: 5040000000 ms of working time is more working time than its calendar reaches in 25 years",
        nodes: ["far-external-task"],
      },
    ]);
    const near = taskWith("near-external-task", { timeout: workingHours(2), calendar: Sparse });
    expect(rows([useOf(near)], [Sparse])).toEqual([]);
    const custom = taskWith("custom-external-task", {
      timeout: workingHours(1400),
      calendar: Custom,
    });
    expect(rows([useOf(custom)], [Custom])).toEqual([]);
  });
});

describe("#1356: a target, its channels and selectors, by their exact text", () => {
  it("names an anonymous target and the channels it has in the messages", () => {
    const target = taskWith(
      "anon-external-task",
      { respondent: PauseRespondent.Delegate },
      anonymous(),
    );
    expect(rows([useOf(target)])).toEqual([
      {
        code: "channel.missing-for-target",
        message:
          "(anonymous class) (anon-external-task) has no channel — list a @Channel({ target: (anonymous class) }) class in @Application({ channels })",
        nodes: ["anon-external-task"],
      },
    ]);
  });

  it("names two channels without a selector by their names, and none when a selector picks", () => {
    const target = taskWith("two-external-task", { respondent: PauseRespondent.Delegate });
    const channel = (name: string): Class =>
      untypedChannel({ name, target, ttl: days(1) })(
        class {
          send(): void {
            return undefined;
          }
        },
      );
    const named = (cls: Class, label: string): Class =>
      Object.defineProperty(cls, "name", { value: label });
    const first = named(channel("a-channel"), "FirstChannel");
    const second = named(channel("b-channel"), "SecondChannel");
    expect(rows([useOf(target)], [first, second])).toEqual([
      {
        code: "channel.ambiguous-for-target",
        message:
          "SomeExternalTask (two-external-task) has 2 channels: FirstChannel, SecondChannel — add a @ChannelSelector({ target: SomeExternalTask }) that picks one, or list one",
        nodes: ["two-external-task"],
      },
    ]);
    const selector = untypedSelector({ name: "pick-channel-selector", target })(
      class {
        selectChannel(): void {
          return undefined;
        }
      },
    );
    expect(rows([useOf(target)], [first, second, selector])).toEqual([]);
  });

  it("a channel that names no target at all is left to the compiler", () => {
    const channel = untypedChannel({ name: "loose-channel", ttl: days(1) })(
      class LooseChannel {
        send(): void {
          return undefined;
        }
      },
    );
    expect(rows([], [channel])).toEqual([]);
  });

  it("a ttl that is no number is refused", () => {
    const target = taskWith("ttl-external-task");
    const channel = untypedChannel({ name: "ttl-channel", target, ttl: "14 days" })(
      class TtlChannel {
        send(): void {
          return undefined;
        }
      },
    );
    expect(rows([useOf(target)], [channel]).map((one) => one.code)).toEqual([
      "channel.ttl-invalid",
    ]);
  });

  it("names a selector with no selectChannel and one for no target, by text and nodes", () => {
    class Plain {
      readonly plain = true;
    }
    const selector = untypedSelector({ name: "stray-channel-selector", target: Plain })(
      class StraySelector {
        readonly stray = true;
      },
    );
    expect(rows([], [selector])).toEqual([
      {
        code: "channel-selector.no-select-method",
        message:
          'StraySelector (@ChannelSelector "stray-channel-selector") has no selectChannel(ctx) method',
        nodes: ["stray-channel-selector"],
      },
      {
        code: "channel-selector.target-invalid",
        message:
          'StraySelector (@ChannelSelector "stray-channel-selector") names Plain, which is no @ToolApproval or @ExternalTask',
        nodes: ["stray-channel-selector"],
      },
    ]);
  });

  it("names an escalation of an external task with its output, and a target that is anonymous", () => {
    const other = taskWith("other-external-task", { output: PurchaseQuestionDto });
    const from = taskWith("from-external-task", { escalatesTo: [other] });
    expect(rows([useOf(from)], [])).toEqual([
      {
        code: "pause.incompatible-escalation-target",
        message:
          "from-external-task escalates to SomeExternalTask, which is of another kind or takes other DTOs — a pause can move only to a target of its kind with the same input and output (SomeExternalTask)",
        nodes: ["from-external-task"],
      },
    ]);
    const approvalFrom = untypedApproval({
      name: "from-tool-approval",
      description: "d",
      input: PurchaseQuestionDto,
      respondent: PauseRespondent.Owner,
      timeout: days(1),
      escalatesTo: [anonymous()],
    })(
      class {
        readonly fixture = true;
      },
    );
    expect(rows([useOf(approvalFrom)], [])).toEqual([
      {
        code: "pause.incompatible-escalation-target",
        message:
          "from-tool-approval escalates to (anonymous class), which is no @ToolApproval or @ExternalTask — a pause can move only to a target of its kind with the same input ((anonymous class))",
        nodes: ["from-tool-approval"],
      },
    ]);
  });
});
