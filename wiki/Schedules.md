# Schedules

A `@Schedule` starts a workflow again and again: at the times of a cron, or every interval (#1615). It is a class of the
project, listed in `@Application({ schedules })`, checked with the rest of the application at assembly.

The instances that run the background work fire it (the roles `All`, the default, and `Worker`); `Ingress` and `Api` do
not. Nothing else is needed: no leader, no second process, no cron of the system.

```ts no-check: needs the project's own workflow
// src/reports/schedules/morning-digest.schedule.ts
import { Schedule, ScheduleCalendarPolicy, Weekday, WorkingWeek } from "@agboss/core";
import { DigestWorkflowStart } from "../digest.workflow.js";

const officeWeek = WorkingWeek.of({
  timeZone: "Europe/Berlin",
  days: [Weekday.Monday, Weekday.Tuesday, Weekday.Wednesday, Weekday.Thursday, Weekday.Friday],
  hours: [{ from: "09:00", to: "18:00" }],
});

@Schedule({
  name: "morning-digest-schedule",
  cron: "0 9 * * *",
  timeZone: "Europe/Berlin",
  start: DigestWorkflowStart,
  calendar: officeWeek,
  whenNonWorking: ScheduleCalendarPolicy.Skip,
})
export class MorningDigestSchedule {}
```

## The options

| Option                          | Default                                | What it does                                                                                                                                                |
| ------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                          | —                                      | kebab-case, ends with `-schedule`, unique in the application: the key its state is kept under                                                               |
| `cron` + `timeZone`, or `every` | —                                      | the cadence, one of the two; `timeZone` is required with a cron                                                                                             |
| `start`                         | —                                      | the `@WorkflowStart` a slot starts, of a workflow the application lists                                                                                     |
| `input`                         | —                                      | the same input for every slot; or a `buildInput(tick)` method, never both                                                                                   |
| `tenant`                        | the built-in tenant                    | whose runs they are; required when the application declares a `tenantContext`                                                                               |
| `calendar`, `whenNonWorking`    | none, `Skip`                           | the working time a slot must fall in, and what happens to one outside it                                                                                    |
| `calendarSearchWindow`          | `days(366)`                            | how far past a closed slot an open one is looked for                                                                                                        |
| `maxCalendarProbes`             | `1_000`                                | how often one evaluation may ask the calendar; a longer search goes on at the next one                                                                      |
| `overlapPolicy`                 | `Skip`                                 | a slot that comes due while the previous run is not over: `Skip`, `BufferOne`, `AllowParallel`                                                              |
| `misfirePolicy`, `misfireGrace` | `FireLatestWithinGrace`, `minutes(15)` | what happens to slots missed in an outage; the grace is at least `seconds(10)`: an instance looks every 5 seconds, a shorter one would drop slots at random |
| `enabled`                       | `true`                                 | `false`: listed, never fired                                                                                                                                |
| `timeout`                       | `seconds(15)`                          | how long the calendar and `buildInput` may take for one slot, at most 24 hours                                                                              |
| `deps`                          | none                                   | what the class's constructor gets                                                                                                                           |

## The cadence

A **cron** has five fields: minute, hour, day of month, month, day of week. Each is `*`, a number, a range `a-b`, a step
`*/n` or `a-b/n`, or a list of those; months and days may be named (`JAN`, `MON`), and Sunday is `0` or `7`.

- When both the day of month and the day of week are restricted, a date matches if **either** does, as in Vixie cron. A
  field that starts with `*` counts as unrestricted, so `*/2` in the day of month with `MON` means Mondays that are also odd days.
- Clocks going forward: a slot in the missing hour fires once, at the instant the clock jumps. Clocks going back: a slot in
  the repeated hour fires once, on its first pass. So `*/5` is silent for 65 minutes that night; an interval
  (`every: minutes(5)`) is not.
- A cron that no date can match (`0 0 30 2 *`) is refused at assembly.

An **interval** (`every: minutes(30)`) is counted from 1970-01-01T00:00Z, not from the start of a process, so every instance
sees the same slots. It is from 10 seconds to 365 days.

## The input

| The start takes                                   | The schedule needs                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| nothing, or a class whose fields are all optional | nothing                                                                           |
| `ScheduleTickDto`                                 | nothing: it gets the slot (`scheduleName`, `scheduledFor`, `firedAt`, `timeZone`) |
| anything else                                     | `input`, or a `buildInput(tick)` method                                           |

`buildInput` only reads: a dependency that writes is `[effect.read-only-kind]` in `agboss check`, and it may be called more
than once for one slot. A schedule has no caller, so an application whose `executionContext` has required fields cannot be scheduled.

## What fires a slot

Each worker instance looks every 5 seconds for schedules that are due. One of them claims a schedule, works out what to do
with its slots, and starts at most one run, in this order:

1. The slot and the id of its run are **reserved** in the schedule's row.
2. The run is put in the root queue under the slot's key; the queue takes one run per slot.
3. The slot is **written down** as fired, with the id of its run, and the schedule goes on to its next one.

From the queue on it is a run like any other: it waits for a free worker, and counts for the tenant's share, its limits and
its budgets. So a slot is the time from which a run may start, not the second in which it does.

**One slot starts one run**, whatever crashes in between and however many instances look:

| What happens                                  | The slot                                                                                                                                                        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the instance dies before the reservation      | the next instance fires it, as soon as the claim has run out                                                                                                    |
| it dies between the reservation and the queue | the same run, under the same id, is queued by the next instance; if the slot is too late by then, that run is cancelled first and the slot is counted as missed |
| it dies after the queue                       | the run goes on, and the next instance writes it down                                                                                                           |
| it stalls past its claim and wakes up         | the store refuses its writes; a run it still queues is the one that was reserved, or is refused                                                                 |
| the clock of the store is set back            | a slot that was looked at is not looked at again                                                                                                                |
| the retention or an erasure removes the run   | the slot stays fired; a run that is reserved but not written down yet keeps its row until it is                                                                 |

The times are the store's: an instance whose own clock is wrong fires no slot early.

## A run that is still going

`overlapPolicy` decides what a slot does when the run of an earlier slot is not over, one that waits in the queue included:

- `Skip`: the slot starts nothing and is counted.
- `BufferOne`: the latest such slot waits, and fires when the run is over, whatever its age by then.
- `AllowParallel`: the slot fires beside it.

A schedule that moves to another tenant forgets the run of the former one.

## Slots that were missed

After an outage at most one of the missed slots fires, however long it was: the latest one, if it is no older than
`misfireGrace` (`FireLatestWithinGrace`), or whatever its age (`CatchUpOne`). The others are counted, not looked at one by one.

No slot that starts nothing is passed over in silence. The log line `schedule.slots-skipped` counts them by reason: too late,
the previous run not over, outside working time, during a pause, dropped by a deployment, erased. It is a warning when slots
were too late, else information. An instance that dies in the moment between the write and the line loses the line alone.

## A schedule with no working slot

When the calendar closes every slot, the schedule is **dormant**. The search starts at the first slot of the cadence and
goes `calendarSearchWindow` further, so a cron whose next date is years away is not dormant for that alone. A dormant
schedule is not an error: `agboss describe` says it and names the window. It is looked at again after a change of the
schedule or of its calendar, or a resume; the same holds, at once, when a calendar of your own answers an instant before the
one it was asked about.

One evaluation asks the calendar at most `maxCalendarProbes` times. A closed night or weekend costs one question however many
slots it holds, so only a calendar that closes many slots one by one comes near it. Then the search keeps its place and goes
on at the next evaluation: the bound never makes a schedule dormant.

A closed slot alone does not make a schedule dormant: the search goes on to the next open one **within the window**. A cron
with fewer dates than one a window (29 February with the default year) is dormant once one of its dates is closed, and stays so
until a change or a resume: give it a longer `calendarSearchWindow`, such as `days(366 * 5)`.

## Deployments and rollbacks

The highest build with a live worker owns the schedules: while versions 1 and 2 run together, version 2 declares and fires
them. When version 2 has no live worker left, version 1 takes them back **with its own definition**: a warning
`schedule.build-rollback-takeover`, and `takeover` on the schedule's row until another build declares it. Slots that fired
stay fired. A schedule that the owning build does not list is disabled.

A slot that had come when a deployment changed the schedule, and that no instance had looked at yet, does not disappear:

| The deployment                                                           | The slot                                                                                                    |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| changed the cadence, the time zone or the calendar                       | fires if the new definition has it too, under the new policies; else it is counted as missed                |
| disabled the schedule, no longer lists it, or moved it to another tenant | does not fire: the warning `schedule.slot-dropped` names it, and the row keeps the latest (`droppedSlotAt`) |
| changed `BufferOne` to another policy                                    | the buffered slot does not fire, with the same warning                                                      |

A slot whose run was being started at that moment is settled first: a run that is in the queue is written down as fired, for
the tenant it was started for, and one that is not is cancelled.

## A pause that is lifted

The slots that came due during an operator's pause are passed over by default: the schedule goes on with the next one. A
resume that asks for a catch-up fires the latest missed slot, once, whatever its age. A pause ends an evaluation under way; a
run it had already put in the queue goes on.

## An erased tenant

The erasure of a tenant ends its schedules ([Erasure](Erasure)): nothing fires, and a pause cannot be lifted. A deployment
that declares a schedule for the tenant, or moves one to it, is refused with the warning `schedule.tenant-erased`: the
application starts and its other schedules run. The refusal holds until the tenant is readmitted in the store of the schedules
(`readmitTenant`); its schedules then start anew with the next look, within a minute.

## Profiles

A profile changes a schedule by its name, in the `schedules` shelf of `defineConfig` or of a YAML profile. A `cron` or an
`every` there replaces the declared cadence whole:

```yaml
schedules:
  morning-digest-schedule:
    enabled: false
```

A name the application has no schedule for is a `ProfileError`.

## What describe shows

```text
schedules
  morning-digest-schedule: cron "0 9 * * *" in Europe/Berlin → digest-workflow (digest-workflow-start) · calendar working-week (skip) · overlap skip · misfire fire-latest-within-grace (15 min)
    next 2026-12-28T08:00:00.000Z, 2026-12-29T08:00:00.000Z, 2026-12-30T08:00:00.000Z
```

The instants are in the text only; `--json` holds the declaration, which does not change with the clock. A calendar that is
a class of the project is not asked: the line then shows the slots before the calendar and says so.

## The rules

| Rule                                                                                | Broken by                                                                                                           |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `[schedule.not-a-schedule]`                                                         | a listed class without `@Schedule`                                                                                  |
| `[schedule.duplicate-name]`                                                         | two schedules of one name                                                                                           |
| `[schedule.start-unlisted]`                                                         | a `start` no listed workflow has                                                                                    |
| `[schedule.cron-invalid]`                                                           | a cron outside the grammar; both cadences, or neither                                                               |
| `[schedule.cron-unreachable]`                                                       | a cron no date can ever match                                                                                       |
| `[schedule.timezone-required]`, `[schedule.timezone-invalid]`                       | a cron without a time zone; a name that is no IANA zone                                                             |
| `[schedule.interval-invalid]`                                                       | `every` out of its bounds, or not whole milliseconds                                                                |
| `[schedule.input-missing]`, `[schedule.input-conflict]`, `[schedule.input-invalid]` | an input or a tenant that is missing, given twice, or refused by its class                                          |
| `[schedule.misfire-grace-invalid]`, `[schedule.calendar-search-window-invalid]`     | a duration out of its bounds                                                                                        |
| `[schedule.option-invalid]`                                                         | a policy that does not exist, an `enabled` that is no boolean, a `maxCalendarProbes` that is no whole number from 1 |
| `[schedule.misfire-grace-too-short-for-scale-to-zero]` (a warning)                  | a grace under 2 minutes on an application that scales to zero                                                       |

The calendar's own rules are `[working-calendar.invalid]` ([Pauses](Pauses)), and a `timeout` out of its bounds is
`[limits.timeout-invalid]`.
