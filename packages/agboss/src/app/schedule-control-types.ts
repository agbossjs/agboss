import type { PauseActor } from "../channels/pause-contexts.js";
import type { EnqueuedExecution } from "./enqueue-types.js";

/** What the operator's calls on the schedules take and answer (#1615). */

/** A schedule as the store has it: what a build declared, and what became of it since. */
export interface ScheduleStatusRecord {
  readonly name: string;
  readonly workflow: string;
  readonly start: string;
  readonly tenantId: string;
  /** `cron "0 9 * * 1-5" in Europe/Berlin`, or `every 300000 ms`. */
  readonly cadence: string;
  readonly timeZone: string;
  /** As declared: `false` when `@Schedule({ enabled: false })` says so, or when the build that runs the schedules no longer has it. */
  readonly enabled: boolean;
  readonly isPaused: boolean;
  /** An operator's words, as the PII policies of the workflow left them. */
  readonly pauseReason?: string | undefined;
  /** When it is looked at next; `undefined` for one that knows no next slot. During a pause it stands still. */
  readonly nextFireAt: Date | undefined;
  /** The latest slot that was decided on: fired, or skipped by a policy. */
  readonly lastSlotAt?: Date | undefined;
  readonly lastFiredAt?: Date | undefined;
  /** The last run it started, a run by `app.triggerScheduleNow` included, until a look finds it over. */
  readonly activeExecutionId?: string | undefined;
  /** Whether a slot waits for the active run to end (`ScheduleOverlapPolicy.BufferOne`). */
  readonly hasBufferedRun: boolean;
  /** Its tenant was erased: it never fires again, unless `app.readmitTenant` lets the tenant begin anew. */
  readonly isErased: boolean;
  /** It is enabled and no slot is to come: its calendar or its cadence has none left. */
  readonly isDormant: boolean;
  /** The latest slot that a deployment dropped: it had come, and the schedule was disabled or moved before anyone looked. */
  readonly droppedSlotAt?: Date | undefined;
  /** The run of a slot that is being started now, or that waits for the end of the pause. */
  readonly reservedExecutionId?: string | undefined;
  /** Set while an older build runs it, since the newer one that had declared it has no live worker left (a rollback). */
  readonly takeover?:
    | {
        /** The build it was taken from. */
        readonly fromBuildId: string;
        readonly at: Date;
      }
    | undefined;
}

/** Who asks; written to the log with what was done, and nowhere else. */
export interface ScheduleCallOptions {
  readonly actor?: PauseActor | undefined;
}

export interface PauseScheduleOptions extends ScheduleCallOptions {
  /** Why: kept with the schedule, masked by the PII policies of the workflow it starts. */
  readonly reason?: string | undefined;
  /** Only when the schedule still belongs to this tenant; moved elsewhere, it is `ScheduleError.Unknown`. */
  readonly tenantId?: string | undefined;
}

export interface ResumeScheduleOptions extends ScheduleCallOptions {
  /** `true`: the latest slot that came due during the pause fires now, once, whatever its age. Default `false`: none of them does. */
  readonly catchUp?: boolean | undefined;
  /** Only when the schedule still belongs to this tenant; moved elsewhere, it is `ScheduleError.Unknown`. */
  readonly tenantId?: string | undefined;
}

export interface TriggerScheduleOptions extends ScheduleCallOptions {
  /**
   * A key of your own (`KeyTextRule`, 1 to 200 characters) that makes the call safe to repeat: asked again under it, the same
   * schedule answers the first run with `deduplicated: true`. It is one of the tenant's keys of `app.enqueue`: used there, or for
   * another schedule, it is `IdempotencyError.KeyConflict`. Needs `@DatabaseStorage({ idempotencySecret })`.
   */
  readonly idempotencyKey?: string | undefined;
  /** Only when the schedule still belongs to this tenant; moved elsewhere, it is `ScheduleError.Unknown`. */
  readonly tenantId?: string | undefined;
}

/**
 * The operator's calls on the schedules (#1615), from an instance of any role. They reach the schedules of the whole application,
 * every tenant's: who may make them is for the caller to check.
 */
export interface ScheduleCommands {
  /** The schedules of the application, by name, as its store has them: one that no worker has declared yet is not there. */
  listSchedules(): Promise<readonly ScheduleStatusRecord[]>;
  /**
   * Stops a schedule until `app.resumeSchedule`, through restarts and deployments. A run that was started goes on; one that is being
   * started now may still begin. Paused already, it takes the new `reason` for the old one, or none.
   * `ScheduleError.Unknown`, `.TenantErased` or `.ReasonNotMaskable`: nothing was changed.
   */
  pauseSchedule(name: string, options?: PauseScheduleOptions): Promise<void>;
  /**
   * Lifts a pause. The slots that came due meanwhile are passed over, unless `catchUp` asks for the latest one. A schedule that is
   * not paused stays as it is. `ScheduleError.Unknown` or `.TenantErased`: nothing was changed.
   */
  resumeSchedule(name: string, options?: ResumeScheduleOptions): Promise<void>;
  /**
   * Starts a run now, beside the schedule's slots: during a pause, outside its calendar and while another run goes on. The run is
   * queued and a worker takes it, as `app.enqueue` does; when no other run of the schedule is going, a slot that comes due
   * meanwhile meets it as the overlap policy says. The input is made by the build of the instance asked, with `tick.isManual`.
   *
   * Without an `idempotencyKey` a repeated call starts a second run. As with `app.enqueue`, a call under a key that rejected may
   * have started one: repeat it under the same key. `ScheduleError.Unknown`, `.TenantErased`, `.Disabled` or `.NotDeclared`: this
   * call started nothing; one made before under the same key may have.
   */
  triggerScheduleNow(name: string, options?: TriggerScheduleOptions): Promise<EnqueuedExecution>;
  /**
   * Lets an erased tenant begin anew: the next declaration of a worker, within a minute, may give it schedules again, with the slots
   * from then on. It brings nothing back: what `app.eraseData` erased stays erased, a pause's reason and the last runs included.
   * Answers whether the tenant was marked as erased.
   */
  readmitTenant(tenantId: string, options?: ScheduleCallOptions): Promise<boolean>;
}
