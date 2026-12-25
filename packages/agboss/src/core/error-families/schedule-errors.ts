import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";

/** The kinds of `ScheduleError`: `switch (error.kind)` is exhaustive. */
export enum ScheduleErrorKind {
  Unknown = "unknown",
  TenantErased = "tenant-erased",
  Disabled = "disabled",
  NotDeclared = "not-declared",
  ReasonNotMaskable = "reason-not-maskable",
}

/** An operator's call on a schedule (`app.pauseSchedule`, `app.resumeSchedule`, `app.triggerScheduleNow`, #1615) was refused: it changed and started nothing. */
export type ScheduleError =
  | ScheduleError.Unknown
  | ScheduleError.TenantErased
  | ScheduleError.Disabled
  | ScheduleError.NotDeclared
  | ScheduleError.ReasonNotMaskable;

/** The variants of `ScheduleError`, each with the facts it carries. */
export declare namespace ScheduleError {
  /** The application's store has no schedule of the name: none was declared by a worker yet, or the name is another. */
  export type Unknown = ErrorVariant<ScheduleErrorKind.Unknown, "schedule.unknown"> & {
    readonly schedule: string;
  };
  /** The schedule's tenant was erased: it never fires again, unless `app.readmitTenant` lets the tenant begin anew. */
  export type TenantErased = ErrorVariant<
    ScheduleErrorKind.TenantErased,
    "schedule.tenant-erased"
  > & { readonly schedule: string };
  /** The schedule is disabled (`enabled: false`), or the build that runs it no longer declares it. */
  export type Disabled = ErrorVariant<ScheduleErrorKind.Disabled, "schedule.disabled"> & {
    readonly schedule: string;
  };
  /** The build of the instance asked does not declare the schedule as the store has it, so it cannot make the run's input. */
  export type NotDeclared = ErrorVariant<ScheduleErrorKind.NotDeclared, "schedule.not-declared"> & {
    readonly schedule: string;
  };
  /** A reason was given, and the build of the instance asked has not the workflow whose PII policies would mask it. */
  export type ReasonNotMaskable = ErrorVariant<
    ScheduleErrorKind.ReasonNotMaskable,
    "schedule.reason-not-maskable"
  > & { readonly schedule: string; readonly workflow: string };
}

/** `ScheduleError`: the family's constructor and its variants'. */
export const ScheduleError: FamilyConstructor<
  ScheduleError,
  {
    Unknown: ScheduleError.Unknown;
    TenantErased: ScheduleError.TenantErased;
    Disabled: ScheduleError.Disabled;
    NotDeclared: ScheduleError.NotDeclared;
    ReasonNotMaskable: ScheduleError.ReasonNotMaskable;
  }
> = defineFamily({
  name: "ScheduleError",
  code: "schedule",
  kinds: ScheduleErrorKind,
  variants: {
    Unknown: [
      "no schedule of this name is in the store: app.listSchedules() names those that are, and a new one is there once a worker has declared it",
    ],
    TenantErased: [
      "the schedule's tenant was erased: it stays stopped until app.readmitTenant and the next declaration",
    ],
    Disabled: ["the schedule is disabled: this call started nothing"],
    NotDeclared: [
      "the build of this instance does not declare the schedule as the store has it: this call started nothing — ask an instance of the build that runs it",
    ],
    ReasonNotMaskable: [
      "the build of this instance has not the workflow the schedule starts, whose PII policies mask the reason: nothing was changed — leave the reason out, or ask an instance that has it",
    ],
  },
});
