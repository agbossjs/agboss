import { appendFileSync } from "node:fs";
import { Application } from "../../../src/application/application.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { env } from "../../../src/environments/index.js";
import {
  Action,
  ChildPlacement,
  DatabaseStorage,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Class,
  type Tracked,
} from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";

/** #1758: a root workflow whose one child runs in a process of its own. A build directory's own modules name its entry. */

/** What the child's step saw of its process. */
export interface AttestedProbe {
  readonly pid: number;
  /** `AGBOSS_MANIFEST_PATH` as the code of the application reads it. */
  readonly manifestPath: string | null;
}

@Action({
  name: "attested-probe-action",
  description: "Says where it ran",
  effect: "at-least-once",
  reason: "a test double: it appends a line of its own",
  timeout: seconds(30),
  input: { request: WorkflowStartTextDto },
  output: WorkflowStartTextDto,
})
class AttestedProbeAction {
  execute({ request }: { readonly request: Tracked<WorkflowStartTextDto> }): WorkflowStartTextDto {
    const probe: AttestedProbe = {
      pid: process.pid,
      manifestPath: process.env.AGBOSS_MANIFEST_PATH ?? null,
    };
    appendFileSync(process.env.AGBOSS_ATTESTED_TEST_PROBE ?? "", `${JSON.stringify(probe)}\n`);
    return { text: request.text };
  }
}

@WorkflowStart({
  name: "attested-child-workflow-start",
  description: "What to do",
  input: WorkflowStartTextDto,
})
class AttestedChildWorkflowStart {}

@WorkflowFinish({
  name: "attested-workflow-finish",
  description: "Done",
  output: WorkflowStartTextDto,
})
class AttestedWorkflowFinish {}

const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@Workflow({
  ...common,
  name: "attested-child-workflow",
  placement: ChildPlacement.IsolatedWorker,
  flow: [
    onStart(AttestedChildWorkflowStart)
      .toAction(AttestedProbeAction)
      .toFinish(AttestedWorkflowFinish),
  ],
})
class AttestedChildWorkflow {}

@WorkflowStart({
  name: "attested-root-workflow-start",
  description: "What to do",
  input: WorkflowStartTextDto,
})
export class AttestedRootWorkflowStart {}

@Workflow({
  ...common,
  name: "attested-root-workflow",
  flow: [
    onStart(AttestedRootWorkflowStart)
      .toWorkflow(AttestedChildWorkflow)
      .toFinish(AttestedWorkflowFinish),
  ],
})
class AttestedRootWorkflow {}

@DatabaseStorage({
  driver: SqliteDriver({ path: env("AGBOSS_SQLITE_TEST_PATH") }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class AttestedStorage {}

/** The application whose processes load `entry`: the module that calls this and exports the class as its default. */
export function attestedApplicationAt(entry: string): Class {
  @Application({
    name: "attested-fork-application",
    version: "1.0.0",
    workflows: [AttestedRootWorkflow],
    isolatedWorker: { entry },
    budgets: TEST_BUDGETS,
    storage: AttestedStorage,
  })
  class AttestedForkApplication {}
  return AttestedForkApplication;
}
