/**
 * #1459 AC4 on the application's own path (`testWith`, the step runner — the path production runs):
 * an `idempotent` action that calls a `writes-db` service outside `runOnce` fails its step, the
 * service never runs, the error names the action and the service; the same writes inside `runOnce`
 * pass, and the action declared `at-least-once` is not wrapped.
 */
import { describe, expect, it } from "vitest";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Idempotency,
  InMemoryFencedEffectRepository,
  Injectable,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../src/index.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { asFixture } from "../helpers/as-fixture.js";
import { Application } from "../../src/application/application.js";
import { testWith } from "../../src/testing/index.js";
import { hours, days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { seconds } from "../../src/units/index.js";

const ledgerCalls: string[] = [];

@Injectable({ effect: "writes-db" })
class AppLedger {
  write(id: string): string {
    ledgerCalls.push(id);
    return id;
  }
}

@Action({
  timeout: seconds(30),
  name: "guarded-write-action",
  description: "Writes the ledger, inside or outside runOnce by its text",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [Idempotency, AppLedger],
})
class GuardedWriteAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly ledger: AppLedger,
  ) {}

  async execute(input: {
    readonly message: { readonly text: string };
  }): Promise<WorkflowFinishTextDto> {
    if (input.message.text === "inside")
      await this.idempotency.runOnce({
        name: "ledger",
        ttl: hours(1),
        execute: () => this.ledger.write("inside"),
      });
    else this.ledger.write("outside");
    return { text: "done" };
  }
}

@Action({
  timeout: seconds(30),
  name: "free-write-action",
  description: "Writes the ledger and says a repeat is acceptable",
  effect: "at-least-once",
  reason: "a duplicate ledger row is acceptable",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [AppLedger],
})
class FreeWriteAction {
  constructor(private readonly ledger: AppLedger) {}

  execute(): WorkflowFinishTextDto {
    this.ledger.write("free");
    return { text: "done" };
  }
}

@WorkflowStart({ name: "guarded-workflow-start", description: "x", input: WorkflowStartTextDto })
class GuardedStart {}

@WorkflowStart({ name: "free-workflow-start", description: "x", input: WorkflowStartTextDto })
class FreeStart {}

@Injectable({
  deps: [Idempotency, AppLedger],
  effect: "writes-idempotent",
  reason: "fences writes through Idempotency.runOnce",
})
class AppOrderFacade {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly ledger: AppLedger,
  ) {}

  async record(mode: string): Promise<string> {
    if (mode === "fenced") {
      const ran = await this.idempotency.runOnce({
        name: "app-facade",
        ttl: hours(1),
        execute: () => this.ledger.write("facade-inside"),
      });
      return ran.result;
    }
    return this.ledger.write("facade-outside");
  }
}

@Action({
  timeout: seconds(30),
  name: "facade-app-action",
  description: "Calls the self-fenced facade in its own body",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [AppOrderFacade],
})
class FacadeAppAction {
  constructor(private readonly facade: AppOrderFacade) {}

  async execute(input: {
    readonly message: { readonly text: string };
  }): Promise<WorkflowFinishTextDto> {
    return { text: await this.facade.record(input.message.text) };
  }
}

@WorkflowStart({ name: "facade-workflow-start", description: "x", input: WorkflowStartTextDto })
class FacadeStart {}

const appMcpTools = {
  read_note: { input: WorkflowStartTextDto, output: WorkflowFinishTextDto },
  delete_note: { input: WorkflowStartTextDto, output: WorkflowFinishTextDto },
};

@McpServer({
  name: "app-notes",
  transport: McpTransport.Http,
  url: "https://notes.example/mcp",
  tools: appMcpTools,
  toolEffects: { read_note: "reads" },
})
class AppNotesServer extends McpServerClient<typeof appMcpTools> {}

@Action({
  timeout: seconds(30),
  name: "mcp-readonly-app-action",
  description: "Calls a mixed MCP server from a read-only step by computed tool name",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [AppNotesServer],
})
class McpReadonlyAppAction {
  constructor(private readonly notes: AppNotesServer) {}

  async execute(input: {
    readonly message: { readonly text: string };
  }): Promise<WorkflowFinishTextDto> {
    const toolName = input.message.text === "write" ? "delete_note" : "read_note";
    return await this.notes.call(toolName, { text: "1" });
  }
}

@WorkflowStart({
  name: "mcp-readonly-workflow-start",
  description: "x",
  input: WorkflowStartTextDto,
})
class McpReadonlyStart {}

@WorkflowFinish({
  name: "guarded-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
class GuardedFinish {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "guarded-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(GuardedStart).toAction(GuardedWriteAction).toFinish(GuardedFinish),
    onStart(FreeStart).toAction(FreeWriteAction).toFinish(GuardedFinish),
    onStart(FacadeStart).toAction(FacadeAppAction).toFinish(GuardedFinish),
    onStart(McpReadonlyStart).toAction(McpReadonlyAppAction).toFinish(GuardedFinish),
  ],
})
class GuardedWorkflow {}

@Application({
  name: "effect-guard-application",
  version: "1.0.0",
  workflows: [GuardedWorkflow],
  providers: [InMemoryFencedEffectRepository],
  services: [AppLedger, AppOrderFacade],
  budgets: TEST_BUDGETS,
})
class EffectGuardApplication {}

const test = testWith(EffectGuardApplication);

describe("#1459 AC4: the guard on the application's own path", () => {
  test("a write moved out of runOnce fails the step before the service runs", async ({ app }) => {
    ledgerCalls.length = 0;

    await expect(app.execute(GuardedStart, { text: "outside" } as never)).rejects.toThrow(
      /guarded-write-action called AppLedger \(writes-db\) in its own body/,
    );
    expect(ledgerCalls).toEqual([]);
  });

  test("the same write inside runOnce passes", async ({ app }) => {
    ledgerCalls.length = 0;

    const result = await app.execute(GuardedStart, { text: "inside" } as never);

    expect(result.output).toEqual({ text: "done" });
    expect(ledgerCalls).toEqual(["inside"]);
  });

  test("the same action declared at-least-once passes", async ({ app }) => {
    ledgerCalls.length = 0;

    await app.execute(FreeStart, { text: "x" } as never);

    expect(ledgerCalls).toEqual(["free"]);
  });

  test("a self-fenced facade runs in the step's body and opens runOnce inside; if it writes outside runOnce, the write is refused", async ({
    app,
  }) => {
    type StartInput = Parameters<typeof app.execute<typeof FacadeStart>>[1];
    ledgerCalls.length = 0;
    const ok = await app.execute(FacadeStart, asFixture<StartInput>({ text: "fenced" }));
    expect(ok.output).toEqual({ text: "facade-inside" });
    expect(ledgerCalls).toEqual(["facade-inside"]);

    ledgerCalls.length = 0;
    await expect(
      app.execute(FacadeStart, asFixture<StartInput>({ text: "unfenced" })),
    ).rejects.toThrow(/facade-app-action called AppLedger \(writes-db\) in its own body/);
    expect(ledgerCalls).toEqual([]);
  });

  test("attack: a read-only step on a mixed MCP server passes on a reads tool and is refused at runtime on a writing tool before MCP executes", async ({
    app,
    mockMcp,
  }) => {
    type StartInput = Parameters<typeof app.execute<typeof McpReadonlyStart>>[1];
    const stub = mockMcp(AppNotesServer).thenReturn({
      read_note: ({ text }) => Promise.resolve({ text: `read:${text}` }),
      delete_note: ({ text }) => Promise.resolve({ text: `deleted:${text}` }),
    });

    const ok = await app.execute(McpReadonlyStart, asFixture<StartInput>({ text: "read" }));
    expect(ok.output).toEqual({ text: "read:1" });
    expect(stub.calls).toEqual([{ tool: "read_note", args: { text: "1" } }]);

    stub.reset().thenReturn({
      read_note: ({ text }) => Promise.resolve({ text: `read:${text}` }),
      delete_note: ({ text }) => Promise.resolve({ text: `deleted:${text}` }),
    });
    await expect(
      app.execute(McpReadonlyStart, asFixture<StartInput>({ text: "write" })),
    ).rejects.toThrow(
      /mcp-readonly-app-action called AppNotesServer \(writes-external\) in its own body: a read-only step reads only/,
    );
    expect(stub.calls).toEqual([]);
  });
});
