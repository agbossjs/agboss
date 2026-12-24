import { IsoDateTime, Text } from "../dto/decorators.js";

/**
 * The slot a schedule fired for (#1615), as the input of a start: a start whose `input` is this class needs no `input` and
 * no `buildInput` on its `@Schedule`. The instants are UTC.
 */
export class ScheduleTickDto {
  @Text({ prompt: "the name of the schedule that started the run" })
  readonly scheduleName!: string;

  @IsoDateTime({ prompt: "the instant the run was planned for" })
  readonly scheduledFor!: string;

  @IsoDateTime({ prompt: "the instant the run was started" })
  readonly firedAt!: string;

  @Text({ prompt: "the time zone the schedule is read in" })
  readonly timeZone!: string;
}
