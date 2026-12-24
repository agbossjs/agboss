import type { Class } from "../../../src/components/injection.js";
import { FileDto } from "../../../src/dto/standard/file.js";
import { Nested, Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import { FilePolicy } from "../../../src/files/file-policy.js";
import { MAX_INLINE_FILE_BYTES } from "../../../src/files/inline-cap.js";
import {
  Action,
  ExecutionContext,
  Schedule,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ScheduleOptions,
  type ScheduleTick,
  type Tracked,
} from "../../../src/index.js";
import { days, kilobytes, minutes } from "../../../src/units/index.js";
import { onStart } from "../../helpers/flow.js";
import { runs } from "./firing.application.js";

/** #1615 — a workflow whose scheduled input has a file too large to ride inline: opening its root writes to the file store. */

class FiledSlotDto {
  @Text({ prompt: "the slot" })
  slot!: string;

  @Nested(FileDto, { prompt: "what to read" })
  document!: FileDto;
}

@Action({
  name: "filed-action",
  description: "Notes the slot it ran for",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: minutes(1),
  input: { given: FiledSlotDto },
  output: WorkflowFinishTextDto,
  deps: [ExecutionContext],
})
class FiledAction {
  constructor(private readonly context: ExecutionContext) {}

  execute({ given }: { readonly given: Tracked<FiledSlotDto> }): { readonly text: string } {
    const { executionId } = this.context;
    runs.began.push({ schedule: "five-schedule", slot: given.slot, executionId, from: 0 });
    return { text: given.slot };
  }
}

@WorkflowStart({
  name: "filed-workflow-start",
  description: "A slot and a file",
  input: FiledSlotDto,
})
export class FiledStart {}

@WorkflowFinish({
  name: "filed-workflow-finish",
  description: "Noted",
  output: WorkflowFinishTextDto,
})
class FiledFinish {}

@FilePolicy({ ttl: days(1), maxFileSize: kilobytes(100), maxTotalFileSize: kilobytes(100) })
class FiledPolicy {}

@Workflow({
  name: "filed-workflow",
  filePolicy: FiledPolicy,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(FiledStart)
    .toAction(FiledAction)
    .toFinish(FiledFinish)],
})
export class FiledWorkflow {}

const EVERY_FIVE = { name: "five-schedule", every: minutes(5), start: FiledStart } as const;

/** A schedule that starts it every five minutes, with the file made anew for each opening. */
export function filedSchedule(options: Partial<ScheduleOptions<typeof FiledStart>>): Class {
  @Schedule({ ...EVERY_FIVE, ...options } as ScheduleOptions<typeof FiledStart>)
  class FiledSchedule {
    buildInput({ scheduledFor }: ScheduleTick): never {
      const bytes = new Uint8Array(MAX_INLINE_FILE_BYTES + 1)
        .fill(1);
      const document = FileDto.fromBytes(bytes, { mediaType: "application/pdf" });
      return { slot: scheduledFor.toISOString(), document } as never;
    }
  }
  return FiledSchedule;
}
