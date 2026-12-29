import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  Injectable,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type StoreDescriptor,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1318 — workflows that differ in their `historyTtl` only, and the applications that keep their history for a day
 * (`retention.executionRecords`), in memory and on SQLite.
 */

/** Hands its text on: one step, no model. */
@Action({
  timeout: seconds(30),
  name: "history-note-action",
  description: "Writes the note down",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class HistoryNoteAction {
  execute({ message }: { message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: message.text });
  }
}

/** The thread's memory: it outlives the history. */
@Memory({
  name: "history-week-memory",
  description: "The thread's turns of a week",
  uncompactedTurns: 2,
  ttl: days(7),
  keptHistory: { maxTurns: 1000 },
})
export class WeekMemory {}

interface NoteWorkflow {
  readonly Start: Class;
  readonly Flow: Class;
}

/** A workflow `<name>-workflow` of one action (or of the `child` it launches), with this `historyTtl`. */
export function noteWorkflowOf(
  name: string,
  historyTtl: Milliseconds | Ttl,
  others: { readonly memory?: Class; readonly child?: Class } = {},
): NoteWorkflow {
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "A note",
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: "The note",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  const { child, memory } = others;
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name: `${name}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl,
    flow: [
      child === undefined
        ? onStart(Start).toAction(HistoryNoteAction).toFinish(Finish)
        : onStart(Start).toWorkflow(child).toFinish(Finish),
    ],
    ...(memory === undefined ? {} : { memory }),
  })
  class Flow {}
  return { Start, Flow };
}

export const short = noteWorkflowOf("short-history", hours(1));
export const forever = noteWorkflowOf("forever-history", Ttl.Forever);
export const longer = noteWorkflowOf("longer-history", days(90));
export const none = noteWorkflowOf("no-history", Ttl.None);
export const remembered = noteWorkflowOf("remembered-history", hours(1), { memory: WeekMemory });
export const shortParent = noteWorkflowOf("short-parent", hours(2), { child: forever.Flow });
export const foreverParent = noteWorkflowOf("forever-parent", Ttl.Forever, { child: short.Flow });

const WORKFLOWS = [
  short.Flow,
  forever.Flow,
  longer.Flow,
  none.Flow,
  remembered.Flow,
  shortParent.Flow,
  foreverParent.Flow,
];

@Application({
  name: "history-ttl-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: WORKFLOWS,
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class HistoryTtlApplication {}

@Application({
  name: "sqlite-history-ttl-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: WORKFLOWS,
  storage: sqliteTestStorage(),
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class SqliteHistoryTtlApplication {}

/** A store of the project written before a workflow had a cutoff of its own: it does not say that it reads one. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class OneCutoffHistoryRepository extends InMemoryExecutionHistoryRepository {
  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  override deleteExpired(cutoff: Date): Promise<number> {
    return super.deleteExpired(cutoff);
  }
}

let count = 0;

/** An application of these workflows and stores; `retention` left out keeps no history. */
export function historyApplicationOf(
  workflows: readonly Class[],
  others: { readonly providers?: readonly Class[]; readonly retention?: object } = {},
): Class {
  count += 1;
  @Application({
    name: `history-ttl-${String(count)}-application`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows,
    budgets: TEST_BUDGETS,
    ...others,
  })
  class HistoryApplication {}
  return HistoryApplication;
}
