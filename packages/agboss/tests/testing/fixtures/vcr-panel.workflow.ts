import {
  Action,
  Agent,
  inline,
  listOf,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { days, seconds } from "../../../src/units/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { onStart, toAgent } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";

/**
 * #1622: workflows whose branches run side by side — `.inParallel([toAgent(Alpha), toAgent(Beta)])`
 * and `.forEachItem(toAgent(Task))` — so a cassette is recorded in whatever order their calls arrive.
 */

export class NoteDto {
  @Text({ prompt: "the note" })
  text!: string;
}

export class TaskDto {
  @Text({ prompt: "the task's name" })
  name!: string;
}

@Agent({
  name: "alpha-agent",
  description: "The first reader",
  prompt: inline("Read it as the first reader."),
  model: "test/alpha",
  input: { message: WorkflowStartTextDto },
  output: NoteDto,
})
export class AlphaAgent {}

@Agent({
  name: "beta-agent",
  description: "The second reader",
  prompt: inline("Read it as the second reader."),
  model: "test/beta",
  input: { message: WorkflowStartTextDto },
  output: NoteDto,
})
export class BetaAgent {}

@Agent({
  name: "task-agent",
  description: "Does one task",
  prompt: inline("Do the task."),
  model: "test/task",
  input: { task: TaskDto },
  output: NoteDto,
})
export class TaskAgent {}

@Action({
  timeout: seconds(30),
  name: "notes-action",
  description: "Every branch's note",
  effect: "read-only",
  input: { notes: listOf(NoteDto) },
  output: NoteDto,
})
export class NotesAction {
  execute(input: { readonly notes: readonly Tracked<NoteDto>[] }): Promise<NoteDto> {
    const texts = input.notes.map((note) => note.text);
    return Promise.resolve({ text: texts.join("; ") });
  }
}

@WorkflowStart({
  name: "panel-workflow-start",
  description: "A message for both readers",
  input: WorkflowStartTextDto,
})
export class PanelStart {}

@WorkflowStart({
  name: "tasks-workflow-start",
  description: "The tasks, one agent each",
  input: listOf(TaskDto),
})
export class TasksStart {}

@WorkflowFinish({
  name: "notes-workflow-finish",
  description: "Every branch's note",
  output: NoteDto,
})
export class NotesFinish {}

/** Both readers at once. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "panel-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PanelStart)
      .inParallel([toAgent(AlphaAgent), toAgent(BetaAgent)])
      .join()
      .toAction(NotesAction)
      .toFinish(NotesFinish),
  ],
})
export class PanelWorkflow {}

/** One agent per task, all at once. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "tasks-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TasksStart)
      .forEachItem(toAgent(TaskAgent), { takeFirst: 4 })
      .join()
      .toAction(NotesAction)
      .toFinish(NotesFinish),
  ],
})
export class TasksWorkflow {}

@Application({
  name: "vcr-panel-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [PanelWorkflow, TasksWorkflow],
  budgets: TEST_BUDGETS,
})
export class VcrPanelApplication {}
