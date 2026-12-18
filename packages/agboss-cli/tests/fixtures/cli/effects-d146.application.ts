// `agboss check` fixture (#1459 Decision 146): (1) a read-only action calling a writing MCP tool on a
// mixed @McpServer by a computed name, and (2) a self-fenced writes-idempotent facade whose own method
// writes outside Idempotency.runOnce. Both pass assembly and must fail the language source check.
import {
  Action,
  Application,
  DatabaseStorage,
  defineEnv,
  Idempotency,
  Injectable,
  secret,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  days,
} from "@agboss/core";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { McpServer, McpServerClient, McpTransport } from "@agboss/core/mcp";
import { seconds } from "@agboss/core/units";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart } from "../../../../agboss/tests/flow/fixtures/paths.js";

const tools = {
  read_note: { input: WorkflowStartTextDto, output: WorkflowFinishTextDto },
  delete_note: { input: WorkflowStartTextDto, output: WorkflowFinishTextDto },
};

@McpServer({
  name: "d146-notes",
  transport: McpTransport.Http,
  url: "https://notes.example/mcp",
  tools,
  toolEffects: { read_note: "reads" },
})
export class D146NotesServer extends McpServerClient<typeof tools> {}

@Injectable({ effect: "writes-db" })
export class D146OrderRepo {
  save(id: string): string {
    return id;
  }
}

@Injectable({
  deps: [Idempotency, D146OrderRepo],
  effect: "writes-idempotent",
  reason: "fences writes through Idempotency.runOnce",
})
export class D146BrokenFacade {
  constructor(
    readonly idempotency: Idempotency,
    private readonly repo: D146OrderRepo,
  ) {}

  place(id: string): string {
    return this.repo.save(id);
  }
}

const chooseTool = (write: boolean): "read_note" | "delete_note" =>
  write ? "delete_note" : "read_note";

@Action({
  name: "d146-sneaky-read-action",
  description: "Calls a writing MCP tool by a computed name",
  timeout: seconds(10),
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  deps: [D146NotesServer],
})
export class D146SneakyReadAction {
  constructor(private readonly notes: D146NotesServer) {}

  async execute(): Promise<void> {
    await this.notes.call(chooseTool(true), { text: "1" });
  }
}

@Action({
  name: "d146-facade-action",
  description: "Calls the self-fenced facade in its own body",
  timeout: seconds(10),
  effect: "idempotent",
  output: WorkflowFinishTextDto,
  deps: [D146BrokenFacade],
})
export class D146FacadeAction {
  constructor(private readonly facade: D146BrokenFacade) {}

  execute(): WorkflowFinishTextDto {
    return { text: this.facade.place("ord-1") };
  }
}

@WorkflowStart({
  name: "d146-workflow-start",
  description: "Starts the D146 fixture workflow",
  input: WorkflowStartTextDto,
})
export class D146WorkflowStart {}

@WorkflowFinish({
  name: "d146-workflow-finish",
  description: "Finishes the D146 fixture workflow",
  output: WorkflowFinishTextDto,
})
export class D146WorkflowFinish {}

@Workflow({
  name: "d146-effects-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(D146WorkflowStart)
      .toAction(D146SneakyReadAction)
      .toAction(D146FacadeAction)
      .toFinish(D146WorkflowFinish),
  ],
})
export class D146EffectsWorkflow {}

const d146Env = defineEnv({
  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
});

@DatabaseStorage({
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: Ttl.Forever,
  ledgerEntriesTtl: Ttl.Forever,
  idempotencySecret: d146Env.idempotencySecret,
})
export class D146DatabaseStorage {}

@Application({
  modelProvider: TestModelProvider,
  name: "d146-effects-application",
  version: "1.0.0",
  workflows: [D146EffectsWorkflow],
  providers: [TestModelProvider],
  storage: D146DatabaseStorage,
  services: [D146NotesServer, D146OrderRepo, D146BrokenFacade],
  budgets: TEST_BUDGETS,
})
export class D146EffectsApplication {}
