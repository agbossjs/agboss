/**
 * #1459 part B: services, ports, tokens, MCP servers and A2A agents say what they do, and the
 * tools and actions above them are checked against it (AC3, AC5): two tools cannot say opposite
 * things of one client, a reading port passes where its writing twin fails, a method-bearing token
 * says what it does, and the escape hatch records a reason but exempts nothing from `effect`.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { effectViolations } from "../../src/components/effect-rules.js";
import { allowancesOf, AllowAmbientEffects } from "../../src/components/allowances.js";
import { Injectable } from "../../src/components/decorators.js";
import { InjectionToken, provide, type Class } from "../../src/components/injection.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { Port } from "../../src/components/port.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { Ttl, seconds } from "../../src/units/index.js";
import { onStart } from "../helpers/flow.js";

@WorkflowFinish({
  name: "svc-effect-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class Finish {}

let made = 0;

/** A class that is nothing but a class. */
const blank = (): Class =>
  class {
    readonly id = 1;
  };

function problemsOf(nodes: readonly Class[], more: object = {}): string[] {
  const id = `svc-effect-${String((made += 1))}`;
  @WorkflowStart({ name: `${id}-workflow-start`, description: id, input: WorkflowStartTextDto })
  class Start {}
  let path = onStart(Start);
  for (const node of nodes) path = path.toAction(node);
  @Workflow({
    name: `${id}-workflow`,
    version: "1.0.0",
    historyTtl: Ttl.Forever,
    flow: [path.toFinish(Finish)],
  })
  class Made {}
  return effectViolations({ name: "svc-effect-app", workflows: [Made], ...more } as never).map(
    (found) => `[${found.code}] ${found.message}`,
  );
}

const codes = (found: readonly string[]): string[] =>
  found.map((one) => /^\[([^\]]+)\]/.exec(one)?.[1] ?? one);

@Injectable({ effect: "reads" })
class Reader {}

@Injectable({ effect: "writes-external" })
class MailClient {}

@Injectable({ effect: "writes-idempotent", reason: "SQL ON CONFLICT DO NOTHING" })
class Upserter {}

@Injectable({ effect: "pure" })
class Calculator {}

@Injectable({ deps: [MailClient] })
class Wrapper {
  constructor(readonly mail: MailClient) {}
}

@Action({
  timeout: seconds(30),
  name: "reads-action",
  description: "x",
  effect: "read-only",
  deps: [Reader, Calculator],
})
class ReadsAction {
  constructor(
    readonly reader: Reader,
    readonly calculator: Calculator,
  ) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "mail-read-action",
  description: "x",
  effect: "read-only",
  deps: [MailClient],
})
class MailReadAction {
  constructor(readonly mail: MailClient) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "upsert-read-action",
  description: "x",
  effect: "read-only",
  deps: [Upserter],
})
class UpsertReadAction {
  constructor(readonly upsert: Upserter) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "wrapped-read-action",
  description: "x",
  effect: "read-only",
  deps: [Wrapper],
})
class WrappedReadAction {
  constructor(readonly wrapper: Wrapper) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "mail-repeat-action",
  description: "x",
  effect: "at-least-once",
  reason: "a duplicate notice is acceptable",
  deps: [MailClient],
})
class MailRepeatAction {
  constructor(readonly mail: MailClient) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

describe("#1459 AC3: one client, one statement", () => {
  it("a tool that says read-only over a writing client fails; reading and pure services pass", () => {
    expect(problemsOf([ReadsAction])).toEqual([]);
    expect(codes(problemsOf([MailReadAction]))).toEqual(["effect.read-only-reaches-write"]);
    expect(codes(problemsOf([UpsertReadAction]))).toEqual(["effect.read-only-reaches-write"]);
  });

  it("the statement stands for what the service holds; an undeclared wrapper is walked through", () => {
    expect(codes(problemsOf([WrappedReadAction]))).toEqual(["effect.read-only-reaches-write"]);
    expect(problemsOf([MailRepeatAction])).toEqual([]);
  });
});

@Port({ effect: "reads" })
abstract class BookingLookup {
  abstract find(id: string): string;
}

@Port({ effect: "writes-external" })
abstract class BookingWrites {
  abstract book(id: string): string;
}

@Injectable({ injectAs: [BookingLookup, BookingWrites], effect: "writes-external" })
class BookingDesk implements BookingLookup, BookingWrites {
  find(id: string): string {
    return id;
  }
  book(id: string): string {
    return id;
  }
}

@Injectable({ effect: "reads", injectAs: [BookingWrites] })
class UnderstatedDesk {
  book(id: string): string {
    return id;
  }
}

@Action({
  timeout: seconds(30),
  name: "lookup-read-action",
  description: "x",
  effect: "read-only",
  deps: [BookingLookup],
})
class LookupReadAction {
  constructor(readonly lookup: BookingLookup) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "writes-read-action",
  description: "x",
  effect: "read-only",
  deps: [BookingWrites],
})
class WritesReadAction {
  constructor(readonly writes: BookingWrites) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

describe("#1459 AC5: one class, a reading port and a writing port", () => {
  it("a read-only action injects the reading port and passes; the writing port fails", () => {
    expect(problemsOf([LookupReadAction])).toEqual([]);
    expect(codes(problemsOf([WritesReadAction]))).toEqual(["effect.read-only-reaches-write"]);
  });

  it("an implementation that says less than a port it serves understates itself", () => {
    const found = effectViolations({
      name: "svc-effect-app",
      workflows: [],
      services: [BookingDesk, UnderstatedDesk],
    } as never).map((one) => `[${one.code}] ${one.message}`);

    expect(found).toEqual([
      "[effect.port-incompatible] UnderstatedDesk says reads but serves BookingWrites, which says writes-external — an implementation says at least what each port it serves says",
    ]);
  });
});

const MAILER = new InjectionToken<{ send(): void }>("mailer", { effect: "writes-external" });
const PLAIN = new InjectionToken<{ readonly limit: number }>("limits");

@Action({
  timeout: seconds(30),
  name: "token-read-action",
  description: "x",
  effect: "read-only",
  deps: [MAILER],
})
class TokenReadAction {
  constructor(readonly mailer: { send(): void }) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "plain-token-action",
  description: "x",
  effect: "read-only",
  deps: [PLAIN],
})
class PlainTokenAction {
  constructor(readonly limits: { readonly limit: number }) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

describe("#1459: an InjectionToken holds pure data or says what its client does", () => {
  it("a writing token fails a read-only action; a data token passes", () => {
    expect(codes(problemsOf([TokenReadAction]))).toEqual(["effect.read-only-reaches-write"]);
    expect(problemsOf([PlainTokenAction])).toEqual([]);
  });

  it("provide(TOKEN, value) refuses a method-bearing value for a token that says nothing", () => {
    expect(() => provide(PLAIN, { limit: 1 })).not.toThrow();
    expect(() => provide(MAILER, { send: () => undefined })).not.toThrow();
    const client = new InjectionToken<{ send(): void }>("silent-client");
    expect(() => provide(client, { send: () => undefined })).toThrow(
      /says nothing of what it does/,
    );
    class Sender {
      send(): void {
        return undefined;
      }
    }
    expect(() => provide(client, new Sender())).toThrow(/says nothing of what it does/);
  });
});

@McpServer({
  name: "files",
  tools: { read_text_file: {}, write_file: {} },
  transport: McpTransport.Stdio,
  command: "node",
  effect: "reads",
  toolEffects: { write_file: "writes-external" },
} as never)
class FilesServer extends McpServerClient<never> {}

@McpServer({
  name: "silent",
  tools: { ping: {} },
  transport: McpTransport.Stdio,
  command: "node",
} as never)
class SilentServer extends McpServerClient<never> {}

@A2AAgent({ name: "peer-a2a-agent", url: "https://peer.example", effect: "reads" })
class ReadingPeer extends A2AClient {}

@Action({
  timeout: seconds(30),
  name: "files-read-action",
  description: "x",
  effect: "read-only",
  deps: [FilesServer],
})
class FilesReadAction {
  constructor(readonly files: FilesServer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "silent-read-action",
  description: "x",
  effect: "read-only",
  deps: [SilentServer],
})
class SilentReadAction {
  constructor(readonly silent: SilentServer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "peer-read-action",
  description: "x",
  effect: "read-only",
  deps: [ReadingPeer],
})
class PeerReadAction {
  constructor(readonly peer: ReadingPeer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

describe("#1459: an MCP server and an A2A agent say what they do; silence counts as writing", () => {
  it("a server that reads passes a read-only action; one that says nothing does not", () => {
    expect(problemsOf([PeerReadAction])).toEqual([]);
    expect(codes(problemsOf([SilentReadAction]))).toEqual(["effect.read-only-reaches-write"]);
  });

  it("a server with a writing tool override is still a server of a statement, trusted as written", () => {
    expect(problemsOf([FilesReadAction])).toEqual([]);
  });
});

describe("#1459: a writes-idempotent statement needs a reason", () => {
  it("a JS caller's service without one is [effect.reason-required]", () => {
    @Injectable({ effect: "writes-idempotent" } as never)
    class Bare {}
    const found = effectViolations({
      name: "svc-effect-app",
      workflows: [],
      services: [Bare],
    } as never);

    expect(found.map((one) => one.code)).toEqual(["effect.reason-required"]);
  });

  it("an InjectionToken or a Port without one throws when it is built", () => {
    expect(() => new InjectionToken("x", { effect: "writes-idempotent" } as never)).toThrow(
      /reason/,
    );
    expect(() => Port({ effect: "writes-idempotent" } as never)(blank())).toThrow(/reason/);
  });
});

describe("#1459: @AllowAmbientEffects, the one escape hatch of this check", () => {
  it("records its reason on the class, in a list the next hatch shares", () => {
    @AllowAmbientEffects({ reason: "a health probe of our own service" })
    class Probe {
      readonly id = 1;
    }

    expect(allowancesOf(Probe)).toEqual([
      { kind: "ambient-effects", reason: "a health probe of our own service" },
    ]);
    expect(allowancesOf(blank())).toEqual([]);
  });

  it("a reason is required and not blank", () => {
    expect(() => AllowAmbientEffects({ reason: "  " })(blank())).toThrow(/needs a reason/);
    expect(() => AllowAmbientEffects({} as never)(blank())).toThrow(/needs a reason/);
  });

  it("does not exempt an action from declaring its effect", () => {
    @AllowAmbientEffects({ reason: "a health probe of our own service" })
    @Action({ timeout: seconds(30), name: "silent-probe-action", description: "x" } as never)
    class SilentProbe {
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }

    expect(codes(problemsOf([SilentProbe]))).toEqual(["effect.undeclared"]);
  });
});
