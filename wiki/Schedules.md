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

| Option | Default | What it does |
| --- | --- | --- |
| `name` | — | kebab-case, ends with `-schedule`, unique in the application: the key its state is kept under |
| `cron` + `timeZone`, or `every` | — | the cadence, one of the two; `timeZone` is required with a cron |
| `start` | — | the `@WorkflowStart` a slot starts, of a workflow the application lists |
| `input` | — | the same input for every slot; or a `buildInput(tick)` method, never both |
| `tenant` | the built-in tenant | whose runs they are; required when the application declares a `tenantContext` |
| `calendar`, `whenNonWorking` | none, `Skip` | the working time a slot must fall in, and what happens to one outside it |
| `calendarSearchWindow` | `days(366)` | how far past a closed slot an open one is looked for |
| `maxCalendarProbes` | `1_000` | how often one evaluation may ask the calendar; a longer search goes on at the next one |
| `overlapPolicy` | `Skip` | a slot that comes due while the previous run is not over: `Skip`, `BufferOne`, `AllowParallel` |
| `misfirePolicy`, `misfireGrace` | `FireLatestWithinGrace`, `minutes(15)` | what happens to slots missed in an outage; the grace is at least `seconds(10)`: an instance looks every 5 seconds, a shorter one would drop slots at random |
| `enabled` | `true` | `false`: listed, never fired |
| `timeout` | `seconds(15)` | how long the calendar and `buildInput` may take for one slot, at most 24 hours |
| `deps` | none | what the class's constructor gets |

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

| The start takes | The schedule needs |
| --- | --- |
| nothing, or a class whose fields are all optional | nothing |
| `ScheduleTickDto` | nothing: it gets the slot (`scheduleName`, `scheduledFor`, `firedAt`, `timeZone`) |
| anything else | `input`, or a `buildInput(tick)` method |

`buildInput` only reads: a dependency that writes is `[effect.read-only-kind]` in `agboss check`, and it may be called more
than once for one slot. At run time, both `buildInput` and a dynamic `@WorkingCalendar`'s `resolveSchedule` / `addWorkingTime`
run under the read-only effect guard (ADR-0041), refusing any call on a writing or outbound dependency with
`IdempotencyError.UnprotectedWrite`. Its `tick` also says whether the slot had waited for an earlier run (`isBufferedCatchUp`) and whether an
operator started the run (`isManual`). A schedule has no caller, so an application whose `executionContext` has required fields cannot be scheduled.

## What fires a slot

Each worker instance looks every 5 seconds for schedules that are due. One of them claims a schedule, works out what to do
with its slots, and starts at most one run, in this order:

1. The slot and the id of its run are **reserved** in the schedule's row.
2. The run is put in the root queue under the slot's key; the queue takes one run per slot.
3. The slot is **written down** as fired, with the id of its run, and the schedule goes on to its next one.

From the queue on it is a run like any other: it waits for a free worker, and counts for the tenant's share, its limits and
its budgets. So a slot is the time from which a run may start, not the second in which it does.

**One slot starts one run**, whatever crashes in between and however many instances look:

| What happens | The slot |
| --- | --- |
| the instance dies before the reservation | the next instance fires it, as soon as the claim has run out |
| it dies between the reservation and the queue | the same run, under the same id, is queued by the next instance; if the slot is too late by then, the slot is given up for good, that run is cancelled and the slot is counted as missed |
| it dies after the queue | the run goes on, and the next instance writes it down |
| it stalls past its claim and wakes up | the store refuses its writes, the queue refuses its run, and it cancels nothing that others have fired since |
| the clock of the store is set back | a slot that was looked at is not looked at again |
| the retention or an erasure removes the run | the slot stays fired; a run that is reserved but not written down yet keeps its row until it is |

The times are the store's: an instance whose own clock is wrong fires no slot early. A changed cadence begins at the store's
time of the change too: when the clock of the instance that declares it is ahead, the slot in between is not lost.

## A run that is still going

`overlapPolicy` decides what a slot does when the run of an earlier slot is not over, one that waits in the queue included:

- `Skip`: the slot starts nothing and is counted.
- `BufferOne`: the latest such slot waits, and fires when the run is over, whatever its age by then.
- `AllowParallel`: the slot fires beside it.

A slot that an instance reserved and did not get to queue is decided on again by the next one: when an operator started a run
meanwhile that is still going, `Skip` skips the slot and `BufferOne` keeps it.

**A crash can cost `BufferOne` one slot, never run one twice.** When an instance dies between giving that reservation up and writing
that the slot is kept, the next instance cannot tell why it was given up. It skips the slot (`dropped`), and the warning
`schedule.reservation-given-up` names the schedule and the slot, once. If the slot must not be lost, start it by hand:
`app.triggerScheduleNow(name, { idempotencyKey })`, with a key of its own for the slot.

A schedule that moves to another tenant forgets the run of the former one.

### A run that no build can start

A run waits in the queue until a worker may start it. A worker of another build may do so once it can read the snapshot that the
run's own build stored. When an instance dies between the queue and that snapshot, or when no build has the workflow any more,
the run waits until somebody acts, as one of `app.enqueue` does. Such a run is not over, so **it holds up its schedule**: with
`Skip` every later slot is skipped, with `BufferOne` the latest one waits.

- What you see: the schedule's own warning `schedule.run-not-started`, at the first look at the schedule after
  five minutes of waiting (with `Skip`, that is its next slot), then at most once an hour, from each instance: the schedule, the
  execution, its thread, how long it has waited. `app.listSchedules()` has the run as
  `activeExecutionId`, and `agboss.instance.schedules.skipped` counts the slots as `overlap`. Besides, the warnings `root-queue.build-blocked` (how many roots wait, and for how long) and `wake.work-refused` (with the
  execution's id), and `schedule.slots-skipped` with the previous run not over, slot after slot.
- What you do: start an instance of the build that queued it, or cancel the run with `app.cancel(threadId)` or
  `agboss threads cancel`. The next slot then fires.

## Slots that were missed

After an outage at most one of the missed slots fires, however long it was: the latest one, if it is no older than
`misfireGrace` (`FireLatestWithinGrace`), or whatever its age (`CatchUpOne`). The others are counted, not looked at one by one.

With `NextWorkingInstant`, slots that would all run at the same opening are one run, that of the latest of them; the log does
not count the others as skipped.

Any other slot that starts nothing is told. The log line `schedule.slots-skipped` counts them by reason: too late,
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

The slots that had come when a deployment changed the schedule, and that no instance had looked at yet, do not disappear. They
are counted by the cadence they came under, not by the new one:

| The deployment | The slots |
| --- | --- |
| changed the cadence, the time zone or the calendar | the latest one the new definition has too fires, under the new policies; the others are counted as missed |
| changed one of them again before any instance looked | the slots the first change left behind do not fire: the warning `schedule.slot-dropped` names the first and counts the others; those that came since are treated as in the row above |
| disabled the schedule, no longer lists it, or moved it to another tenant | none fires: the warning `schedule.slot-dropped` names the first and counts the others, and the row keeps `droppedSlotAt` |
| changed `BufferOne` to another policy | the buffered slot does not fire, with the same warning |

When the running build cannot read the former cadence, because a newer one wrote it, the warning gives the time span and says
that the number is not known; it is kept with the reserved slot, so a crash in between does not lose it.

A slot of the former cadence that waits for its working calendar to open keeps its place. The slots of the new cadence count
from the change on, by the clock of the store. When the clock of the instance that declares it is behind the store's, the
first slot may lie before the change, by no more than that difference; it fires once, like any other.

The slots are told in the log right after the decision is in the store. An instance that dies between the two loses that one
message: every slot still fires at most once, but the count of the missed ones is not told again.

A slot whose run was being started at that moment is settled first: a run that is in the queue is written down as fired, for
the tenant it was started for, and one that is not is cancelled. When the data of that run was erased meanwhile, the slot is
counted as erased, and the schedule goes on with its next one.

## What an operator can do

The calls are on the `App`, on an instance of any role. They reach the schedules of **every tenant** of the application: who may
make them is for your code to check, as with `app.listHeld`.

```ts no-check: needs the project's own application
for (const schedule of await app.listSchedules())
  console.log(schedule.name, schedule.nextFireAt, schedule.isPaused, schedule.pauseReason);

await app.pauseSchedule("morning-digest-schedule", { reason: "the mail provider is down", actor: { id: "ops-7" } });
await app.resumeSchedule("morning-digest-schedule", { catchUp: true });
const run = await app.triggerScheduleNow("morning-digest-schedule", { idempotencyKey: "digest-of-28-december" });
```

| Call | What it does |
| --- | --- |
| `app.listSchedules()` | every schedule in the store, by name: what a build declared and what became of it. One that no worker has declared yet is not there |
| `app.pauseSchedule(name, { reason?, actor? })` | no slot fires until the resume, through restarts and deployments. A run that was started goes on. A second pause replaces the reason |
| `app.resumeSchedule(name, { catchUp?, actor? })` | the slots of the pause are passed over, and the schedule goes on with the next one; `catchUp: true` fires the latest of them, once, whatever its age. A schedule that is not paused stays as it is |
| `app.triggerScheduleNow(name, { idempotencyKey?, actor? })` | starts a run now, beside the slots |
| `app.readmitTenant(tenantId, { actor? })` | lets an erased tenant have schedules again; answers whether it was marked as erased |

A row of `listSchedules` has, besides the declaration, `isPaused` and `pauseReason`, `nextFireAt`, `lastSlotAt` and `lastFiredAt`,
`activeExecutionId`, `hasBufferedRun`, `isErased`, `isDormant` (enabled, and no slot to come), `droppedSlotAt`,
`reservedExecutionId` and `takeover`.

**The reason** is kept with the schedule after the PII policies of the workflow it starts were applied. An instance whose build has
not that workflow refuses a call with a reason and changes nothing; without a reason it pauses. **The actor** goes to the log
(`schedule.paused`, `schedule.resumed`, `schedule.triggered`, `schedule.tenant-readmitted`) and not into the store.

All of them but `listSchedules` are refused inside `Idempotency.runOnce`, as every call that starts or changes something is
(`IdempotencyError.ExternalCallInTransaction`): make them after it.

### A run started by hand

`triggerScheduleNow` puts a run in the root queue and answers it as `app.enqueue` does. The build of the instance you ask makes the
input: `scheduledFor` and `firedAt` are both now, and `isManual` is `true`. The run is of no slot, so it takes no slot's place and is
not in the ledger of the slots.

- It starts during a pause, outside the calendar, for a dormant schedule, and beside a run that is still going.
- When no other run of the schedule is going, it becomes the active one, and every slot decided on after the call has answered
  treats it as `overlapPolicy` says. A slot that an instance was putting in the queue at that very moment may still start beside it.
- **Give an `idempotencyKey` when a second run would do harm.** Asked again under the same key, the call answers the first run with
  `deduplicated: true`, for as long as the store keeps its row; only when the key is older than 24 hours **and** the
  idempotency secret was rotated since, a second run starts. Without a key each call starts a run. The key needs
  `@DatabaseStorage({ idempotencySecret })`; only its digest is stored. It is one of the tenant's keys of `app.enqueue`: used
  there or for another schedule, it is `IdempotencyError.KeyConflict`.
- A call under a key that rejected may have started the run: repeat it under the same key. `ExecutionError.AlreadyTerminal` is the
  exception: the run was accepted and is over, its record may be gone, and a repeat may start a second one. Look at what the run did
  before you start another.
- When a deployment gave the schedule another workflow or start since, the key is an `IdempotencyError.KeyConflict` too, and
  nothing is written. The first run is not lost: it runs on the workflow it was accepted for. While no build has that workflow, it
  waits in the queue, and the workers warn of it with `wake.work-refused`.

### What is refused

A refused call changed and started nothing. The error is a `ScheduleError`, with the name in `schedule`:

| Error | When |
| --- | --- |
| `ScheduleError.Unknown` | the store has no schedule of the name |
| `ScheduleError.TenantErased` | the data of its tenant was erased |
| `ScheduleError.Disabled` | a trigger of a schedule that is disabled, or that the running build no longer lists |
| `ScheduleError.NotDeclared` | a trigger asked of an instance whose build has not the schedule, or has it for another tenant |
| `ScheduleError.ReasonNotMaskable` | a reason given to an instance whose build has not the workflow |

A pause ends an evaluation under way; a run it had already put in the queue goes on, and one that was being started may still begin.

### From the command line, or over HTTP

```bash
agboss schedules list --all-tenants
agboss schedules pause morning-digest-schedule --reason stock-take --dry-run
agboss schedules resume morning-digest-schedule --catch-up --yes
agboss schedules trigger morning-digest-schedule --idempotency-key digest-of-28-december --yes
```

The commands start the project's own application for the call, or go to a running instance with `--remote <url>` ([CLI](CLI)), which
serves `/control/v1/schedules` ([Context and authorization](Context-And-Authorization)). Three things differ from the calls on the `App`:

- **They keep to one tenant.** A command or a request names the schedule's tenant (`--tenant`, `tenantId`; the default tenant when it names
  none), and a schedule of another tenant is `schedule.unknown`, as one that is not there.
- **A change is confirmed.** It needs `--yes`, or `--dry-run`: the schedule as it is and `wouldChange`, with nothing asked of the
  application. A dry run is refused for an unknown schedule, an erased tenant and the trigger of a disabled schedule. It cannot see whether the
  build declares the schedule, can mask a reason, or met the key before.
- **Who did it** is the token's operator over HTTP, in the log and in the two `control.audit` entries, which also have the schedule and the
  run a trigger started: never the key or the reason.

A trigger whose answer was lost (exit 9, or a `mayHaveRun`) is asked again under the same `--idempotency-key`; without a key a second
call is a second run. The code `execution.already-terminal` is the exception, as above. `agboss schedules trigger` itself runs nothing: a worker takes
the run. `app.readmitTenant` has no command and no route.

## An erased tenant

The erasure of a tenant ends its schedules ([Erasure](Erasure)): nothing fires, and a pause cannot be lifted. A deployment
that declares a schedule for the tenant, or moves one to it, is refused with the warning `schedule.tenant-erased`: the
application starts and its other schedules run. The refusal holds until an operator readmits the tenant
(`app.readmitTenant`); its schedules then start anew with the next look, within a minute. Nothing that was erased comes back.

## The metrics

`agboss.cluster.schedules.due` is how many schedules need a worker now, `agboss.instance.schedules.fired` counts the slots that
started a run, and `agboss.instance.schedules.skipped` those that started none, by the reasons of the log: `overlap`, `non-working`,
`misfire`, `paused`, `dropped`, `erased` ([Metrics](Metrics)). A number the log cannot tell is not counted either. An instance that
dies between the write and the line loses the count with it, and a fire whose write was answered by an error although it landed is
not counted.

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

| Rule | Broken by |
| --- | --- |
| `[schedule.not-a-schedule]` | a listed class without `@Schedule` |
| `[schedule.duplicate-name]` | two schedules of one name |
| `[schedule.start-unlisted]` | a `start` no listed workflow has |
| `[schedule.cron-invalid]` | a cron outside the grammar; both cadences, or neither |
| `[schedule.cron-unreachable]` | a cron no date can ever match |
| `[schedule.timezone-required]`, `[schedule.timezone-invalid]` | a cron without a time zone; a name that is no IANA zone |
| `[schedule.interval-invalid]` | `every` out of its bounds, or not whole milliseconds |
| `[schedule.input-missing]`, `[schedule.input-conflict]`, `[schedule.input-invalid]` | an input or a tenant that is missing, given twice, or refused by its class |
| `[schedule.misfire-grace-invalid]`, `[schedule.calendar-search-window-invalid]` | a duration out of its bounds |
| `[schedule.option-invalid]` | a policy that does not exist, an `enabled` that is no boolean, a `maxCalendarProbes` that is no whole number from 1 |
| `[schedule.misfire-grace-too-short-for-scale-to-zero]` (a warning) | a grace under 2 minutes on an application that scales to zero |

The calendar's own rules are `[working-calendar.invalid]` ([Pauses](Pauses)), and a `timeout` out of its bounds is
`[limits.timeout-invalid]`.
