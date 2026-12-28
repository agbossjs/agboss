/**
 * #1615 AC1: the assembly rules of `@Application({ schedules })` — the class, its name, its cadence, its start, its input,
 * its bounds and its calendar —, all at once and before anything runs; and the warning for a grace shorter than a cold start.
 */
import { describe, expect, it } from "vitest";
import { Application, type ApplicationOptions } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { Text } from "../../src/dto/index.js";
import {
  ExecutionContext,
  Schedule,
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleTickDto,
  TenantContext,
  WorkflowStart,
  WorkingWeek,
  Weekday,
  type ScheduleOptions,
} from "../../src/index.js";
import {
  decoratedSchedulesOf,
  scheduleOf as scheduleMetaOf,
} from "../../src/schedules/schedule.decorator.js";
import { recordDeclaration } from "../../src/flow/decorators/declaration.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { inputViolations, startsOf } from "../../src/schedules/schedule-input-rules.js";
import { scheduleViolations } from "../../src/schedules/schedule-rules.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { ComponentOptions } from "../../src/components/component-options.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, minutes, ms, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  DigestWorkflow,
  MapStart,
  OptionalStart,
  TextStart,
  TickStart,
} from "./fixtures/digest.js";

const NIGHTLY = { cron: "0 2 * * *", timeZone: "Europe/Berlin" } as const;

/** A schedule class of the tick start, with `options` over a valid declaration. */
function scheduleOf(options: Partial<Record<keyof ScheduleOptions, unknown>> = {}): Class {
  @Schedule({
    name: "nightly-schedule",
    start: TickStart,
    ...NIGHTLY,
    ...options,
  } as ScheduleOptions)
  class NightlySchedule {}
  return NightlySchedule;
}

function applicationWith(
  schedules: readonly Class[],
  more: Partial<ApplicationOptions> = {},
): Class {
  @Application({
    name: "scheduled-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [DigestWorkflow],
    budgets: TEST_BUDGETS,
    schedules,
    ...more,
  })
  class ScheduledApplication {}
  return ScheduledApplication;
}

async function rawViolationsOf(
  schedules: readonly Class[],
  more: Partial<ApplicationOptions> = {},
) {
  const error: unknown = await applicationOf(applicationWith(schedules, more)).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error === undefined) return [];
  if (!(error instanceof ConfigError.GraphRules))
    throw new Error("the assembly failed for another reason", { cause: error });
  return error.violations;
}

async function violationsOf(
  schedules: readonly Class[],
  more: Partial<ApplicationOptions> = {},
): Promise<string[]> {
  return (await rawViolationsOf(schedules, more)).map(
    (found) => `[${found.code}] ${found.message}`,
  );
}

const one = async (options: Partial<Record<keyof ScheduleOptions, unknown>>): Promise<string> => {
  const found = await violationsOf([scheduleOf(options)]);
  expect(found).toHaveLength(1);
  return found[0] ?? "";
};

const oneRaw = async (options: Partial<Record<keyof ScheduleOptions, unknown>>) => {
  const [found] = await rawViolationsOf([scheduleOf(options)]);
  expect(found).toBeDefined();
  if (found === undefined) throw new Error("expected one violation");
  return found;
};

describe("#1615: what a schedule is", () => {
  it("a valid cron and a valid interval assemble", async () => {
    @Schedule({ name: "poll-schedule", every: minutes(5), start: TickStart })
    class PollSchedule {}

    expect(await violationsOf([scheduleOf(), PollSchedule])).toEqual([]);
  });

  it("an undecorated class and a second schedule of one name are refused together", async () => {
    class Bare {
      readonly isDecorated = false;
    }
    const found = await violationsOf([Bare, scheduleOf(), scheduleOf()]);

    expect(found).toEqual([
      "[schedule.not-a-schedule] Bare in scheduled-application's schedules has no @Schedule({ name, start, … }) decorator",
      '[schedule.duplicate-name] "nightly-schedule" names NightlySchedule and NightlySchedule in scheduled-application\'s schedules — give each its own name',
    ]);
  });

  it("the name ends with its kind", async () => {
    expect(await one({ name: "nightly" })).toBe(
      '[name.kind-suffix] "nightly" on @Schedule — name it "nightly-schedule"',
    );
  });
});

describe("#1615: the cadence", () => {
  it.each([
    ["99 9 * * *", "schedule.cron-invalid", "minute"],
    ["@daily", "schedule.cron-invalid", "5 fields"],
    ["0 0 31 2 *", "schedule.cron-unreachable", "no calendar date"],
  ])("cron %s is [%s]", async (cron, code, text) => {
    const message = await one({ cron });

    expect(message).toContain(`[${code}] nightly-schedule`);
    expect(message).toContain(text);
  });

  it("a cron needs its time zone, and a real one", async () => {
    expect(await one({ timeZone: undefined })).toContain("[schedule.timezone-required]");
    expect(await one({ timeZone: "Europe/Atlantis" })).toContain("[schedule.timezone-invalid]");
    expect(await one({ timeZone: "+02:00" })).toContain("[schedule.timezone-invalid]");
  });

  it.each([seconds(9), ms(10_000.5), days(366), Number.NaN])(
    "an interval of %s ms is [schedule.interval-invalid]",
    async (every) => {
      expect(await one({ cron: undefined, timeZone: undefined, every })).toContain(
        "[schedule.interval-invalid]",
      );
    },
  );

  it.each([seconds(10), days(365)])(
    "an interval of %s ms is at a bound and allowed",
    async (every) => {
      const schedule = scheduleOf({ cron: undefined, timeZone: undefined, every });

      expect(await violationsOf([schedule])).toEqual([]);
    },
  );

  it("both cadences, or none, is no cadence", async () => {
    expect(await one({ every: minutes(5) })).toContain("[schedule.cron-invalid]");
    expect(await one({ cron: undefined })).toContain("[schedule.cron-invalid]");
  });
});

describe("#1615: the start and its input", () => {
  it("a start no workflow of the application has is refused", async () => {
    class Elsewhere {
      readonly isListed = false;
    }

    expect(await one({ start: Elsewhere })).toContain("[schedule.start-unlisted]");
  });

  it("a start with required input needs an input or a buildInput", async () => {
    expect(await one({ start: TextStart })).toContain("[schedule.input-missing]");
  });

  it("a start that takes nothing it requires, and the tick start, need none", async () => {
    expect(await violationsOf([scheduleOf({ start: OptionalStart })])).toEqual([]);
    expect(await violationsOf([scheduleOf({ start: MapStart })])).toEqual([]);
    expect(await violationsOf([scheduleOf()])).toEqual([]);
  });

  it("a static input is checked against the start, its value never told", async () => {
    const message = await one({ start: TextStart, input: { text: 41_227 } });

    expect(message).toContain("[schedule.input-invalid]");
    expect(message).toContain("text");
    expect(message).not.toContain("41227");
    expect(await violationsOf([scheduleOf({ start: TextStart, input: { text: "go" } })])).toEqual(
      [],
    );
  });

  it("an input and a buildInput together conflict; a buildInput alone is enough", async () => {
    // an input is typed by `.agboss/types.d.ts`, which the starts of a unit test are not in: `never` fits it
    const text = { text: "go" } as never;
    @Schedule({ name: "both-schedule", ...NIGHTLY, start: TextStart, input: text })
    class BothSchedule {
      buildInput(): never {
        throw new Error("not called at assembly");
      }
    }
    @Schedule({ name: "built-schedule", ...NIGHTLY, start: TextStart })
    class BuiltSchedule {
      buildInput(): never {
        throw new Error("not called at assembly");
      }
    }

    const found = await violationsOf([BothSchedule, BuiltSchedule]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[schedule.input-conflict] both-schedule");
  });

  it("a declared tenant context needs the schedule's tenant, valid", async () => {
    class DeskTenant extends TenantContext {
      @Text()
      readonly plan!: string;
    }
    const more = { tenantContext: DeskTenant };

    expect(await violationsOf([scheduleOf()], more)).toEqual([
      expect.stringContaining("[schedule.input-missing] nightly-schedule"),
    ]);
    expect(await violationsOf([scheduleOf({ tenant: { tenantId: "acme" } })], more)).toEqual([
      expect.stringContaining("[schedule.input-invalid] nightly-schedule"),
    ]);
    const whole = scheduleOf({ tenant: { tenantId: "acme", plan: "gold" } });
    expect(await violationsOf([whole], more)).toEqual([]);
  });

  it("an application whose executions need values no schedule can give is told so", async () => {
    class CallerContext extends ExecutionContext {
      @Text()
      readonly caller!: string;
    }

    expect(await violationsOf([scheduleOf()], { executionContext: CallerContext })).toEqual([
      expect.stringContaining("[schedule.input-missing] nightly-schedule"),
    ]);
  });
});

describe("#1615: the bounds and the calendar", () => {
  it.each([seconds(9), Number.NaN, Number.POSITIVE_INFINITY])(
    "a misfireGrace of %s ms is [schedule.misfire-grace-invalid]",
    async (misfireGrace) => {
      expect(await one({ misfireGrace })).toContain("[schedule.misfire-grace-invalid]");
    },
  );

  it("a timeout above a day, or none at all, is [limits.timeout-invalid]", async () => {
    const overDay = await one({ timeout: hours(25) });
    expect(overDay).toContain("[limits.timeout-invalid]");
    expect(overDay).toContain("nightly-schedule: timeout");
    expect(await one({ timeout: ms(0) })).toContain("[limits.timeout-invalid]");
  });

  it("a calendarSearchWindow is a positive duration", async () => {
    expect(await one({ calendarSearchWindow: ms(0) })).toContain(
      "[schedule.calendar-search-window-invalid]",
    );
  });

  it("a calendar that cannot work is [working-calendar.invalid]", async () => {
    const calendar = WorkingWeek.of({
      timeZone: "Nowhere/None",
      days: [Weekday.Monday],
      hours: [{ from: "09:00", to: "17:00" }],
    });

    expect(await one({ calendar })).toContain("[working-calendar.invalid] nightly-schedule");
  });
});

describe("#1615: the values it chooses among", () => {
  it.each([
    [
      { overlapPolicy: "cancel" },
      'overlapPolicy is "cancel", none of ScheduleOverlapPolicy.Skip ("skip"), ScheduleOverlapPolicy.BufferOne ("buffer-one"), ScheduleOverlapPolicy.AllowParallel ("allow-parallel")',
    ],
    [
      { misfirePolicy: "fire-all" },
      'misfirePolicy is "fire-all", none of ScheduleMisfirePolicy.FireLatestWithinGrace ("fire-latest-within-grace"), ScheduleMisfirePolicy.CatchUpOne ("catch-up-one")',
    ],
    [
      { whenNonWorking: "later" },
      'whenNonWorking is "later", none of ScheduleCalendarPolicy.Skip ("skip"), ScheduleCalendarPolicy.NextWorkingInstant ("next-working-instant")',
    ],
    [{ overlapPolicy: null }, "overlapPolicy is null, none of"],
    [{ enabled: "no" }, 'enabled is "no", neither true nor false'],
    [{ enabled: 0 }, "enabled is 0, neither true nor false"],
    [{ maxCalendarProbes: 0 }, "maxCalendarProbes is 0, not a whole number from 1"],
    [{ maxCalendarProbes: 2.5 }, "maxCalendarProbes is 2.5, not a whole number from 1"],
    [{ maxCalendarProbes: Number.POSITIVE_INFINITY }, "not a whole number from 1"],
  ])("%o is [schedule.option-invalid], with the values that exist", async (options, text) => {
    const message = await one(options);

    expect(message).toContain("[schedule.option-invalid] nightly-schedule: ");
    expect(message).toContain(text);
  });

  it("every value that exists assembles", async () => {
    const all = [
      ...Object.values(ScheduleOverlapPolicy).map((overlapPolicy) => ({ overlapPolicy })),
      ...Object.values(ScheduleMisfirePolicy).map((misfirePolicy) => ({ misfirePolicy })),
      ...Object.values(ScheduleCalendarPolicy).map((whenNonWorking) => ({ whenNonWorking })),
      { enabled: false },
      { maxCalendarProbes: 1 },
    ];
    for (const options of all) expect(await violationsOf([scheduleOf(options)])).toEqual([]);
  });
});

describe("#1615: a grace shorter than a cold start", () => {
  const warned = async (
    options: Partial<Record<keyof ScheduleOptions, unknown>>,
    scaleToZero = true,
  ): Promise<readonly string[]> => {
    const application = applicationWith([scheduleOf(options)], { deployment: { scaleToZero } });
    return assemblyWarningsOf(await applicationOf(application))
      .map((warning) => warning.code)
      .filter((code) => code.startsWith("schedule."));
  };
  const CODE = "schedule.misfire-grace-too-short-for-scale-to-zero";

  it("warns under two minutes on an application that scales to zero", async () => {
    expect(await warned({ misfireGrace: seconds(119) })).toEqual([CODE]);
    expect(await warned({ misfireGrace: minutes(2) })).toEqual([]);
    expect(await warned({})).toEqual([]);
  });

  it("not on one that stays up, nor for a policy that reads no grace, nor a disabled schedule", async () => {
    const short = { misfireGrace: seconds(30) };

    expect(await warned(short, false)).toEqual([]);
    expect(await warned({ ...short, misfirePolicy: ScheduleMisfirePolicy.CatchUpOne })).toEqual([]);
    expect(await warned({ ...short, enabled: false })).toEqual([]);
  });
});

describe("#1615: violation details, messages, and decorator defaults", () => {
  it("reports component names and descriptive messages for cadence, bounds, inputs, and options", async () => {
    const interval = await oneRaw({ cron: undefined, timeZone: undefined, every: seconds(5) });
    expect(interval.nodes).toEqual(["nightly-schedule"]);
    expect(interval.message).toContain("every is 5000, not a whole number of milliseconds");

    const both = await oneRaw({ every: seconds(5) });
    expect(both.code).toBe("schedule.cron-invalid");
    expect(both.nodes).toEqual(["nightly-schedule"]);
    expect(both.message).toContain("both cron and every");

    const neither = await oneRaw({ cron: undefined });
    expect(neither.code).toBe("schedule.cron-invalid");
    expect(neither.message).toContain("neither cron nor every");

    const noZone = await oneRaw({ timeZone: undefined });
    expect(noZone.message).toContain("wall clock");

    const badZone = await oneRaw({ timeZone: "Europe/Atlantis" });
    expect(badZone.message).toContain("is no IANA time zone");

    const badTimeout = await oneRaw({ timeout: ms(0) });
    expect(badTimeout.nodes).toEqual(["nightly-schedule"]);
    expect(badTimeout.message).toContain("timeout is 0, not a positive duration");

    const badGrace = await oneRaw({ misfireGrace: seconds(9) });
    expect(badGrace.nodes).toEqual(["nightly-schedule"]);
    expect(badGrace.message).toContain("misfireGrace is 9000");

    const badWindow = await oneRaw({ calendarSearchWindow: ms(0) });
    expect(badWindow.nodes).toEqual(["nightly-schedule"]);
    expect(badWindow.message).toContain("calendarSearchWindow is 0");

    const badName = await oneRaw({ name: "nightly" });
    expect(badName.nodes).toEqual(["nightly"]);

    const badOpt = await oneRaw({ overlapPolicy: { bad: true } });
    expect(badOpt.nodes).toEqual(["nightly-schedule"]);
    expect(badOpt.message).toContain("overlapPolicy is [object Object], none of");

    const missingInput = await oneRaw({ start: TextStart });
    expect(missingInput.nodes).toEqual(["nightly-schedule"]);
    expect(missingInput.message).toContain("requires an input");

    const invalidInput = await oneRaw({ start: TextStart, input: { text: 41_227 } });
    expect(invalidInput.nodes).toEqual(["nightly-schedule"]);

    class Bare {
      readonly isDecorated = false;
    }
    const [bare, dup] = await rawViolationsOf([Bare, scheduleOf(), scheduleOf()]);
    expect(bare?.nodes).toEqual(["scheduled-application"]);
    expect(dup?.nodes).toEqual(["scheduled-application"]);

    const conflictText = { text: "go" } as never;
    @Schedule({ name: "conflict-schedule", ...NIGHTLY, start: TextStart, input: conflictText })
    class ConflictSchedule {
      buildInput(): never {
        throw new Error("not called");
      }
    }
    const [conflict] = await rawViolationsOf([ConflictSchedule]);
    expect(conflict?.nodes).toEqual(["conflict-schedule"]);

    class DeskTenant extends TenantContext {
      @Text()
      readonly plan!: string;
    }
    const [missingTenant] = await rawViolationsOf([scheduleOf()], { tenantContext: DeskTenant });
    expect(missingTenant?.nodes).toEqual(["nightly-schedule"]);
    const [badTenant] = await rawViolationsOf([scheduleOf({ tenant: { tenantId: "acme" } })], {
      tenantContext: DeskTenant,
    });
    expect(badTenant?.nodes).toEqual(["nightly-schedule"]);

    class CallerContext extends ExecutionContext {
      @Text()
      readonly caller!: string;
    }
    const [missingExec] = await rawViolationsOf([scheduleOf()], {
      executionContext: CallerContext,
    });
    expect(missingExec?.nodes).toEqual(["nightly-schedule"]);
  });

  it("refuses a WorkflowStart from an unlisted workflow and an anonymous start/schedule class", async () => {
    @WorkflowStart({
      name: "other-workflow-start",
      description: "Unlisted start",
      input: ScheduleTickDto,
    })
    class OtherStart {
      readonly isStart = true;
    }

    const unlisted = await oneRaw({ start: OtherStart });
    expect(unlisted.code).toBe("schedule.start-unlisted");
    expect(unlisted.nodes).toEqual(["nightly-schedule"]);
    expect(unlisted.message).toContain(
      "OtherStart is no start of scheduled-application's workflows",
    );

    const anonStart = Object.defineProperty(
      class {
        readonly isAnon = true;
      },
      "name",
      { value: "" },
    );
    const anonStartErr = await oneRaw({ start: anonStart });
    expect(anonStartErr.message).toContain("its start is no start of");

    const anonBare = Object.defineProperty(
      class {
        readonly isAnon = true;
      },
      "name",
      { value: "" },
    );
    const [anonBareErr] = await rawViolationsOf([anonBare]);
    expect(anonBareErr?.message).toContain("(anonymous class)");
  });

  it("startsOf ignores non-workflow classes and non-start nodes; scheduleViolations accepts omitted schedules", () => {
    class NotAWorkflow {
      readonly isWorkflow = false;
    }
    class UndecoratedNode {
      readonly isUndecorated = true;
    }
    class SyntheticWorkflow {
      readonly isSynthetic = true;
    }
    recordDeclaration(SyntheticWorkflow, {
      kind: ComponentKind.Workflow,
      options: {
        name: "synthetic-workflow",
        version: "1.0.0",
        historyTtl: days(1),
        flow: [{ source: { kind: ComponentKind.WorkflowStart, node: UndecoratedNode }, steps: [] }],
      },
    });
    const starts = startsOf({ workflows: [NotAWorkflow, SyntheticWorkflow, DigestWorkflow] });
    expect(starts.has(TickStart)).toBe(true);
    expect(starts.has(NotAWorkflow)).toBe(false);
    expect(starts.has(UndecoratedNode)).toBe(false);
    expect(new Set(starts.keys())).toStrictEqual(
      new Set([TickStart, TextStart, OptionalStart, MapStart]),
    );

    let readWorkflows = 0;
    const options: ApplicationOptions = {
      name: "no-schedules-application",
      version: "1.0.0",
      modelProvider: TestModelProvider,
      get workflows(): readonly Class[] {
        readWorkflows += 1;
        return [DigestWorkflow];
      },
      budgets: TEST_BUDGETS,
    };
    const components = asFixture<ComponentOptions>({ scheduleMetaOf: () => undefined });
    expect(scheduleViolations(options, components)).toEqual([]);
    expect(readWorkflows).toBe(0);
  });

  it("strips undefined options so defaults apply, records decorator name, and filters undecorated schedules", async () => {
    const cls = scheduleOf({ enabled: undefined, misfireGrace: undefined });
    const meta = scheduleMetaOf(cls);
    expect(meta?.enabled).toBe(true);
    expect(meta?.misfireGrace).toBe(minutes(15));
    class Bare {
      readonly isDecorated = false;
    }
    expect(decoratedSchedulesOf([cls, Bare])).toEqual([cls]);

    const unknown = await rawViolationsOf([
      scheduleOf({ notARealOption: true } as Partial<Record<keyof ScheduleOptions, unknown>>),
    ]);
    expect(unknown[0]?.message).toContain("@Schedule");
  });

  it("reports a generic refusal message when input validation throws a non-Error value", () => {
    const throwingInput: Record<string, unknown> = {};
    Object.defineProperty(throwingInput, "value", {
      enumerable: true,
      get() {
        const notAnError: unknown = "non-error-thrown";
        throw notAnError;
      },
    });
    const cls = scheduleOf({ start: MapStart });
    const meta = scheduleMetaOf(cls);
    if (meta === undefined) throw new Error("expected schedule metadata");
    const options: ApplicationOptions = {
      name: "scheduled-application",
      version: "1.0.0",
      modelProvider: TestModelProvider,
      workflows: [DigestWorkflow],
      budgets: TEST_BUDGETS,
    };
    const [found] = inputViolations(options, startsOf(options), cls, {
      ...meta,
      input: throwingInput,
    });
    expect(found?.code).toBe("schedule.input-invalid");
    expect(found?.message).toBe("nightly-schedule: it was refused");
  });
});
