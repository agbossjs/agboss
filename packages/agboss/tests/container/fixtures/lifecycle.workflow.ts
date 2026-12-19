import {
  Agent,
  Injectable,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type OnDestroy,
  type OnInit,
  type OnStart,
  type OnStop,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { onStart } from "../../helpers/flow.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";

/** What the hooks and the tool did, in order (`Pool.onInit`, `search started`, …). */
export const events: string[] = [];

/** Holds the tool's call until `open()`: an execution still running when the app closes. */
class Gate {
  #open: () => void = () => undefined;
  #entered: () => void = () => undefined;
  closed = Promise.resolve();
  entered = Promise.resolve();

  shut(): void {
    this.closed = new Promise<void>((open) => {
      this.#open = open;
    });
    this.entered = new Promise<void>((entered) => {
      this.#entered = entered;
    });
  }

  arrive(): Promise<void> {
    this.#entered();
    return this.closed;
  }

  open(): void {
    this.#open();
  }
}
export const gate = new Gate();

/** A component with every hook, its log line named after it. */
abstract class Hooked implements OnInit, OnStart, OnStop, OnDestroy {
  onInit(): void {
    events.push(`${this.constructor.name}.onInit`);
  }

  onStart(): void {
    events.push(`${this.constructor.name}.onStart`);
  }

  onStop(): void {
    events.push(`${this.constructor.name}.onStop`);
  }

  onDestroy(): void {
    events.push(`${this.constructor.name}.onDestroy`);
  }
}

/** The dependency: a connection pool. */
@Injectable()
export class ConnectionPoolProvider extends Hooked {}

/** The dependant: an index over the pool. */
@Injectable({ deps: [ConnectionPoolProvider] })
export class JobIndexService extends Hooked {
  constructor(readonly connectionPoolProvider: ConnectionPoolProvider) {
    super();
  }
}

export class JobQueryDto {
  @Text({ prompt: "what to search" })
  text!: string;
}

@Tool({
  name: "search-jobs-tool",
  description: "Searches jobs",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: JobQueryDto,
  output: JobQueryDto,
  deps: [JobIndexService],
})
export class SearchJobsTool {
  constructor(readonly jobIndexService: JobIndexService) {}

  async execute(input: JobQueryDto): Promise<JobQueryDto> {
    events.push("search started");
    await gate.arrive();
    events.push("search finished");
    return input;
  }
}

@Agent({
  name: "scout-agent",
  description: "Searches jobs",
  prompt: inline("Search jobs."),
  model: "stub/scout",
  tools: [SearchJobsTool],
})
export class ScoutAgent {}

@WorkflowStart({
  name: "search-workflow-start",
  description: "A search",
  input: WorkflowStartTextDto,
})
export class SearchWorkflowStart {}

@WorkflowFinish({
  name: "search-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class SearchWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "lifecycle-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(SearchWorkflowStart)
    .toAgent(ScoutAgent)
    .toFinish(SearchWorkflowFinish)],
  providers: [JobIndexService, ConnectionPoolProvider],
})
export class LifecycleWorkflow {}

@Application({
  name: "lifecycle-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [LifecycleWorkflow],
  budgets: TEST_BUDGETS,
})
export class LifecycleApplication {}

/** A pool whose `onInit` fails: the application does not start. */
@Injectable()
export class BrokenPoolProvider implements OnInit {
  onInit(): void {
    throw new Error("no database at start");
  }
}

@Tool({
  name: "broken-search-jobs-tool",
  description: "Searches jobs",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: JobQueryDto,
  output: JobQueryDto,
  deps: [BrokenPoolProvider],
})
export class BrokenSearchJobsTool {
  constructor(readonly brokenPoolProvider: BrokenPoolProvider) {}

  execute(input: JobQueryDto): Promise<JobQueryDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "broken-scout-agent",
  description: "Searches jobs",
  prompt: inline("Search jobs."),
  model: "stub/scout",
  tools: [BrokenSearchJobsTool],
})
export class BrokenScoutAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "broken-lifecycle-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(SearchWorkflowStart)
    .toAgent(BrokenScoutAgent)
    .toFinish(SearchWorkflowFinish)],
  providers: [BrokenPoolProvider],
})
export class BrokenLifecycleWorkflow {}

@Application({
  name: "broken-lifecycle-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [BrokenLifecycleWorkflow],
  budgets: TEST_BUDGETS,
})
export class BrokenLifecycleApplication {}
