/**
 * #860 (mutation shard `a2a-direct`): the direct-reply rule on an application's declarations alone
 * — each problem's code and text: a question role and an approval tool among an agent's tools, an
 * effect behind a harmless service, an A2A client, an action committed with no undo, a recursion;
 * each problem once; a token, a cycle of deps, a class of no decorator (as a tool, a node, a
 * workflow, an export, an expose) read past without a throw; a skill option of no reply; the start
 * of no listed workflow; every violation placed on the application.
 */
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { hours, minutes, Ttl, days } from "../../../src/units/index.js";
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../../src/a2a/index.js";
import { A2AEndpoint, A2AReply } from "../../../src/a2a/a2a-endpoint.decorator.js";
import {
  boundClassesOf,
  declaredEffectOf,
  effectOf,
  effectsOf,
  isMixedMcpServer,
} from "../../../src/a2a/a2a-effect-reach.js";
import { Idempotency } from "../../../src/app/idempotency.js";
import { Injectable, McpServer } from "../../../src/components/decorators.js";
import { InjectionToken, type Class, type Token } from "../../../src/components/injection.js";
import { McpServerClient } from "../../../src/components/mcp-client.js";
import { Port } from "../../../src/components/port.js";
import type {
  PortEffectOptions,
  ServiceEffectClass,
} from "../../../src/components/service-effect.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { defineEnv } from "../../../src/index.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { messageSkillViolations } from "../../../src/a2a/a2a-message-skill-rule.js";
import type { ApplicationOptions } from "../../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { declarationOf } from "../../../src/flow/decorators/declaration.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { McpEndpoint } from "../../../src/mcp/mcp-endpoint.decorator.js";
import {
  OnceLevelWorkflow,
  OnceLevelWorkflowStart,
} from "../../app/fixtures/undo-once.workflow.js";
import { onStart } from "../../helpers/flow.js";
import {
  AskingAgent,
  CallingAction,
  CommittedAction,
  FirstLedgerAgent,
  LoopService,
  REGION,
  RuleA2AAgent,
  LateEffectAction,
  PlainAgent,
  PlainTool,
  PortAction,
  PortMcpServer,
  UnboundPortAction,
  SecondLedgerAgent,
  TokenAction,
} from "../fixtures/direct-rule-units.fixture.js";

@WorkflowFinish({
  name: "unit-rule-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class UnitRuleFinish {}

let made = 0;

/** A start whose workflow runs `nodes` in order (agents and actions), and that workflow. */
function skillOf(nodes: readonly Class[]): { readonly start: Class; readonly workflow: Class } {
  const id = `unit-rule-${String((made += 1))}`;
  @WorkflowStart({ name: `${id}-workflow-start`, description: id, input: WorkflowStartTextDto })
  class Start {}
  let path = onStart(Start);
  for (const node of nodes)
    path =
      declarationOf(node)?.kind === ComponentKind.Agent ? path.toAgent(node) : path.toAction(node);
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `${id}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [path.toFinish(UnitRuleFinish)],
  })
  class Made {}
  return { start: Start, workflow: Made };
}

const nameOf = (start: Class): string => declarationOf(start)?.options.name ?? start.name;

/** An expose of `exports` whose first export answers with a direct message, `skills` over it. */
function exposeOf(exports: readonly Class[]): Class {
  const first = exports[0];
  @A2AEndpoint({
    name: "unit-rule-a2a-expose",
    version: "1.0.0",
    description: "Direct replies",
    ttl: { tasks: hours(24), messages: minutes(15) },
    skills: exports.map((start) => (start === first ? { start, reply: A2AReply.Message } : start)),
  })
  class Made {}
  return Made;
}

const violationsOf = (
  workflows: readonly Class[],
  endpoints: readonly Class[],
  more: Partial<ApplicationOptions> = {},
) =>
  messageSkillViolations({
    name: "unit-rule-application",
    workflows,
    endpoints,
    ...more,
  } as ApplicationOptions);

/** The problems of a skill running `nodes`: each `[code] text`, the skill's prefix cut. */
function problemsOf(nodes: readonly Class[], more: Partial<ApplicationOptions> = {}): string[] {
  const { start: exported, workflow } = skillOf(nodes);
  return violationsOf([workflow], [exposeOf([exported])], more).map(
    (found) =>
      `[${found.code}] ${found.message.replace(/^.* must be stateless, but /, "").replace(/ — answer with a task.*$/, "")}`,
  );
}

describe("#860: a direct-reply skill's problems, each with its code and text", () => {
  it("an agent's question role and approval tool are pauses; a class of no decorator among its tools is read past", () => {
    expect(problemsOf([AskingAgent])).toEqual([
      "[a2a.message-skill-pause] asking-agent asks TckInputExternalTask (an external task)",
      "[a2a.message-skill-pause] ApprovedReadTool asks for approval",
    ]);
  });

  it("an effect behind a harmless service, and an A2A client, are effects; a token and a cycle of deps are none", () => {
    expect(problemsOf([LateEffectAction, CallingAction, TokenAction, PlainAgent])).toEqual([
      "[a2a.message-skill-effect] Made injects Idempotency, which changes things outside the run",
      "[a2a.message-skill-effect] Made injects RuleA2AAgent, which changes things outside the run",
    ]);
  });

  it("a port bound by injectAs to an MCP server is that effect; a port bound to nothing is refused", () => {
    expect(problemsOf([PortAction], { services: [PortMcpServer] })).toEqual([
      "[a2a.message-skill-effect] Made injects PortMcpServer, which changes things outside the run",
    ]);
    expect(problemsOf([UnboundPortAction])).toEqual([
      "[a2a.message-skill-effect] Made injects UnboundPort, which changes things outside the run",
    ]);
  });

  it("an action committed with no undo declares its undo", () => {
    expect(problemsOf([CommittedAction])).toEqual([
      "[a2a.message-skill-compensation] committed-action declares its undo",
    ]);
  });

  it("a problem two agents share is one problem", () => {
    expect(problemsOf([FirstLedgerAgent, SecondLedgerAgent])).toEqual([
      "[a2a.message-skill-effect] LedgerReadTool injects FencedEffectRepository, which changes things outside the run",
    ]);
  });

  it("a node of no decorator is read past: another rule names it", () => {
    expect(problemsOf([PlainTool])).toEqual([]);
  });

  it("a recursion launches the workflow itself", () => {
    const found = violationsOf([OnceLevelWorkflow], [exposeOf([OnceLevelWorkflowStart])]);

    expect(found.map((one) => one.code)).toContain("a2a.message-skill-child");
  });

  it("is placed on the application, prefixed by the skill that answers with a message", () => {
    const { start: exported, workflow } = skillOf([CommittedAction]);

    expect(violationsOf([workflow], [exposeOf([exported])])).toEqual([
      {
        code: "a2a.message-skill-compensation",
        message: `${nameOf(exported)} answers with a direct message (A2AReply.Message) and must be stateless, but committed-action declares its undo — answer with a task (A2AReply.Task) or drop it`,
        nodes: ["unit-rule-application"],
      },
    ]);
  });
});

describe("#860: what the direct-reply rule reads past", () => {
  it("the skill's workflow found among several; a start of no listed workflow has none", () => {
    const quiet = skillOf([PlainAgent]);
    const busy = skillOf([CommittedAction]);

    expect(violationsOf([quiet.workflow, busy.workflow], [exposeOf([busy.start])])).toHaveLength(1);
    expect(violationsOf([quiet.workflow], [exposeOf([busy.start])])).toEqual([]);
  });

  it("a workflow, an export or an expose of no decorator, an MCP expose: nothing thrown, nothing found", () => {
    const { start: exported, workflow } = skillOf([PlainAgent]);
    @McpEndpoint({ name: "unit-rule-mcp-expose", version: "1.0.0", tools: [exported] })
    class UnitMcpEndpoint {}

    expect(violationsOf([PlainTool, workflow], [exposeOf([exported, PlainTool])])).toEqual([]);
    expect(violationsOf([workflow], [UnitMcpEndpoint, PlainTool])).toEqual([]);
  });

  it("a defaultSkill of no export is placed on the application", () => {
    const { start: exported, workflow } = skillOf([PlainAgent]);
    @A2AEndpoint({
      name: "unit-default-a2a-expose",
      version: "1.0.0",
      description: "Direct replies",
      defaultSkill: PlainTool,
      ttl: { tasks: hours(24), messages: minutes(15) },
      skills: [exported],
    })
    class DefaultExpose {}

    expect(violationsOf([workflow], [DefaultExpose]).map((found) => found.nodes)).toEqual([
      ["unit-rule-application"],
    ]);
  });
});

@Injectable()
class ReachHarmless {}
@Injectable({ deps: [Idempotency] })
class ReachWriter {}
@Injectable({ deps: [ReachHarmless] })
class ReachViaHarmless {}
@Injectable({ deps: [ReachWriter] })
class ReachViaWriter {}
@Injectable({ deps: [ReachHarmless, ReachWriter] })
class ReachSecondDepWrites {}
abstract class ReachPort {
  abstract port(): void;
}
@Injectable()
class ReachHarmlessPortImpl extends ReachPort {
  port(): void {
    return undefined;
  }
}
@Injectable({ deps: [Idempotency] })
class ReachWritingPortImpl extends ReachPort {
  port(): void {
    return undefined;
  }
}
@Injectable({ deps: [ReachPort] })
class ReachUsesPort {}
@Injectable({ deps: [Clock] })
class ReachUsesClock {}
abstract class ReachOwnClock extends Clock {}
@Injectable({ deps: [ReachOwnClock] })
class ReachUsesOwnClock {}
class ReachUndecorated {
  readonly kind = "undecorated";
}
@Injectable({ deps: [ReachUndecorated] })
class ReachUsesUndecorated {}
@Injectable({ deps: [RuleA2AAgent] })
class ReachUsesA2A {}

describe("#1319: the effect a component's deps reach", () => {
  it("none behind a harmless service; the effect itself; one behind another service; the first of several deps", () => {
    expect(effectOf(ReachViaHarmless, [])).toBeUndefined();
    expect(effectOf(ReachWriter, [])).toBe(Idempotency);
    expect(effectOf(ReachViaWriter, [])).toBe(Idempotency);
    expect(effectOf(ReachSecondDepWrites, [])).toBe(Idempotency);
    expect(effectOf(ReachUsesA2A, [])).toBe(RuleA2AAgent);
  });

  it("a cycle of deps ends with none", () => {
    expect(effectOf(LoopService, [])).toBeUndefined();
  });

  it("a port is the effect of the class bound to it, or what that class reaches; a harmless one, none, whatever else is bound", () => {
    expect(effectOf(ReachUsesPort, [ReachHarmlessPortImpl])).toBeUndefined();
    expect(effectOf(ReachUsesPort, [ReachHarmlessPortImpl, ReachWriter])).toBeUndefined();
    expect(effectOf(ReachUsesPort, [ReachWritingPortImpl])).toBe(Idempotency);
    expect(effectOf(ReachUsesPort, [ReachPort as never])).toBe(ReachPort);
  });

  it("a port that nothing bound implements is the effect itself", () => {
    expect(effectOf(ReachUsesPort, [])).toBe(ReachPort);
    expect(effectOf(ReachUsesUndecorated, [])).toBe(ReachUndecorated);
  });

  it("the clocks and contexts every container has are no effect, nor a class that extends one", () => {
    expect(effectOf(ReachUsesClock, [])).toBeUndefined();
    expect(effectOf(ReachUsesOwnClock, [])).toBeUndefined();
  });

  it("a port with several implementations is the first effect among them, in the order bound", () => {
    expect(effectOf(ReachUsesPort, [ReachHarmlessPortImpl, ReachWritingPortImpl])).toBe(
      Idempotency,
    );
    expect(effectOf(ReachUsesPort, [ReachWritingPortImpl, ReachHarmlessPortImpl])).toBe(
      Idempotency,
    );
  });

  it("a value token and a function with no prototype are read past, the first with bound classes about", () => {
    const arrow = () => 1;
    @Injectable({ deps: [REGION as never, arrow as never] })
    class ReachUsesOdd {}

    expect(effectOf(ReachUsesOdd, [ReachHarmlessPortImpl])).toBe(arrow);
    @Injectable({ deps: [REGION as never] })
    class ReachUsesValue {}
    expect(effectOf(ReachUsesValue, [ReachHarmlessPortImpl, ReachWriter])).toBeUndefined();
  });

  it("a node of the flow, declared and not a component, is no port without a class", () => {
    @Injectable({ deps: [PlainAgent] })
    class ReachUsesAgent {}

    expect(effectOf(ReachUsesAgent, [])).toBeUndefined();
  });

  it("a port bound to an MCP server is that server", () => {
    expect(effectOf(PortAction, [PortMcpServer])).toBe(PortMcpServer);
  });
});

describe("#1319: the classes an application can bind to a port", () => {
  it("its providers and services, then those of its workflows and their children", () => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "reach-bound-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(ReachBoundStart).toFinish(UnitRuleFinish)],
      providers: [ReachHarmless],
      services: [ReachHarmlessPortImpl],
    })
    class BoundWorkflow {}
    const plain = skillOf([PlainAgent]).workflow;

    const bound = boundClassesOf({
      providers: [ReachWriter],
      services: [ReachViaWriter],
      workflows: [BoundWorkflow, plain, PlainTool],
    } as never);

    expect(bound).toEqual([ReachWriter, ReachViaWriter, ReachHarmless, ReachHarmlessPortImpl]);
    expect(boundClassesOf({ workflows: [] } as never)).toEqual([]);
  });
});

@WorkflowStart({
  name: "reach-bound-workflow-start",
  description: "Reach",
  input: WorkflowStartTextDto,
})
class ReachBoundStart {}

const READS_TOKEN = new InjectionToken<string>("reads-token", { effect: "reads" });
const WRITES_TOKEN = new InjectionToken<string>("writes-token", { effect: "writes-external" });
const READ_TOKEN = new InjectionToken<{ read(): string }>("read-token", { effect: "reads" });
const WRITE_TOKEN = new InjectionToken<{ send(): void }>("write-token", {
  effect: "writes-external",
});
const EMPTY_ENV = defineEnv({});

@Injectable({ effect: "reads", deps: [Idempotency] })
class DeclaredReadsService {}

@Injectable({ effect: "writes-db", deps: [Idempotency] })
class DeclaredWritesService {}

@Port({ effect: "reads" })
abstract class DeclaredReadsPort {
  abstract read(): void;
}

@Port({ effect: "writes-db" })
abstract class DeclaredWritesPort {
  abstract write(): void;
}

@A2AAgent({ name: "reads-a2a-agent", url: "https://peer.example", effect: "reads" })
class DeclaredReadsA2AAgent extends A2AClient {}

@McpServer({
  name: "reads-mcp-server",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: {},
  effect: "reads",
})
class DeclaredReadsMcpServer extends McpServerClient<Record<string, never>> {}

@Injectable({ effect: "reads", deps: [Idempotency] })
class DeclaredReadsPortImpl extends ReachPort {
  port(): void {
    return undefined;
  }
}

@Injectable({ effect: "writes-db", deps: [Idempotency] })
class DeclaredWritesPortImpl extends ReachPort {
  port(): void {
    return undefined;
  }
}

@Injectable({ deps: [DeclaredReadsService] })
class UsesDeclaredReads {}

@Injectable({ deps: [DeclaredWritesService] })
class UsesDeclaredWrites {}

@Injectable({ deps: [DeclaredReadsPort] })
class UsesDeclaredReadsPort {}

@Injectable({ deps: [DeclaredWritesPort] })
class UsesDeclaredWritesPort {}

@Injectable({ deps: [Idempotency, RuleA2AAgent] })
class UsesTwoEffects {}

@Injectable({ deps: [ReachWriter] })
class DiamondLeft {}

@Injectable({ deps: [ReachWriter] })
class DiamondRight {}

@Injectable({ deps: [DiamondLeft, DiamondRight] })
class UsesDiamond {}

describe("#1459: declaredEffectOf, trusted statements in effectOf, and effectsOf", () => {
  it.each<[string, Token, string | undefined]>([
    ["InjectionToken with statement", READS_TOKEN, "reads"],
    ["InjectionToken with writing statement", WRITES_TOKEN, "writes-external"],
    ["InjectionToken without statement", REGION, undefined],
    ["@Injectable with effect", DeclaredReadsService, "reads"],
    ["@Injectable without effect", ReachHarmless, undefined],
    ["@A2AAgent with explicit reads effect", DeclaredReadsA2AAgent, "reads"],
    ["@A2AAgent without effect defaults to writes-external", RuleA2AAgent, "writes-external"],
    ["@McpServer with explicit reads effect", DeclaredReadsMcpServer, "reads"],
    ["@McpServer without effect defaults to writes-external", PortMcpServer, "writes-external"],
    ["@Port with reads effect", DeclaredReadsPort, "reads"],
    ["@Port with writes-db effect", DeclaredWritesPort, "writes-db"],
    ["undecorated class", ReachUndecorated, undefined],
  ])("declaredEffectOf(%s) -> %s", (_label, token, expected) => {
    expect(declaredEffectOf(token)).toBe(expected);
  });

  it("effectOf trusts non-writing statements on deps and port implementations", () => {
    expect(effectOf(UsesDeclaredReads, [])).toBeUndefined();
    expect(effectOf(UsesDeclaredReadsPort, [])).toBeUndefined();
    expect(effectOf(UsesDeclaredWrites, [])).toBe(DeclaredWritesService);
    expect(effectOf(UsesDeclaredWritesPort, [])).toBe(DeclaredWritesPort);
    expect(effectOf(ReachUsesPort, [DeclaredReadsPortImpl])).toBeUndefined();
    expect(effectOf(ReachUsesPort, [DeclaredReadsPortImpl, ReachWritingPortImpl])).toBe(
      Idempotency,
    );
  });

  it("effectsOf collects every reachable effect in order, stops at statements, resolves ports, and handles cycles", () => {
    expect(effectsOf(UsesTwoEffects, [])).toEqual([Idempotency, RuleA2AAgent]);
    expect(effectsOf(UsesDiamond, [])).toEqual([Idempotency]);
    expect(effectsOf(LoopService, [])).toEqual([]);
    expect(effectsOf(ReachViaHarmless, [])).toEqual([]);
    expect(effectsOf(ReachViaWriter, [])).toEqual([Idempotency]);
    expect(effectsOf(UsesDeclaredWrites, [])).toEqual([DeclaredWritesService]);
    expect(effectsOf(UsesDeclaredReads, [])).toEqual([]);
    expect(effectsOf(UsesDeclaredReadsPort, [])).toEqual([]);
    expect(effectsOf(ReachUsesPort, [])).toEqual([ReachPort]);
    expect(effectsOf(ReachUsesPort, [DeclaredWritesPortImpl])).toEqual([DeclaredWritesPortImpl]);
    expect(effectsOf(ReachUsesPort, [DeclaredReadsPortImpl])).toEqual([]);
    expect(effectsOf(ReachUsesPort, [ReachWritingPortImpl])).toEqual([Idempotency]);
    expect(effectsOf(ReachUsesPort, [DeclaredWritesPortImpl, ReachWritingPortImpl])).toEqual([
      DeclaredWritesPortImpl,
      Idempotency,
    ]);
  });
});

@Injectable({ effect: "pure" })
class PureService {}

@Injectable({ effect: "reads", deps: [Idempotency] })
class TrustedReaderHidingEffect {}

@Injectable({ effect: "writes-idempotent", reason: "SQL upsert" })
class IdempotentWriterService {}

@Injectable({ effect: "writes-db", deps: [FencedEffectRepository] })
class TrustedDbWriterHidingFence {}

@Injectable({ effect: "writes-external" })
class ExternalWriterService {}

@A2AAgent({ name: "reading-peer-a2a-agent", url: "https://peer.example", effect: "reads" })
class ReadingA2APeer extends A2AClient {}

@McpServer({
  name: "reading-mcp-server",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: {},
  effect: "reads",
})
class ReadingMcpServer extends McpServerClient<Record<string, never>> {}

@Port({ effect: "reads" })
abstract class DeclaredReadingPort {
  abstract read(): string;
}

@Port({ effect: "writes-db" })
abstract class DeclaredWritingPort {
  abstract write(): void;
}

abstract class MultiEffectPort {
  abstract act(): void;
}

@Injectable({
  injectAs: [MultiEffectPort],
  effect: "writes-external",
  deps: [FencedEffectRepository],
})
class DirectEffectPortImpl implements MultiEffectPort {
  act(): void {
    return undefined;
  }
}

@Injectable({ injectAs: [MultiEffectPort], effect: "reads", deps: [Idempotency] })
class TrustedReaderPortImpl implements MultiEffectPort {
  act(): void {
    return undefined;
  }
}

@Injectable({ injectAs: [MultiEffectPort], deps: [Idempotency] })
class UndeclaredPortImpl implements MultiEffectPort {
  act(): void {
    return undefined;
  }
}

@Injectable({ deps: [DeclaredReadingPort] })
class UsesDeclaredReadingPort {}

@Injectable({ deps: [DeclaredWritingPort] })
class UsesDeclaredWritingPort {}

@Injectable({ deps: [TrustedReaderHidingEffect] })
class UsesTrustedReader {}

@Injectable({ deps: [TrustedDbWriterHidingFence] })
class UsesTrustedDbWriter {}

@Injectable({ deps: [MultiEffectPort] })
class UsesMultiEffectPort {}

@Injectable({ deps: [ReachViaWriter, FencedEffectRepository, RuleA2AAgent, ReachWriter] })
class UsesManyEffects {}

describe("#1459: declaredEffectOf env/pure/idempotent coverage and injectAs multi-effect reach", () => {
  it.each<readonly [string, Token, ServiceEffectClass | undefined]>([
    ["env contract token", EMPTY_ENV, undefined],
    ["plain data token", REGION, undefined],
    ["reading token", READ_TOKEN, "reads"],
    ["writing token", WRITE_TOKEN, "writes-external"],
    ["undeclared service", ReachHarmless, undefined],
    ["pure service", PureService, "pure"],
    ["reading service", TrustedReaderHidingEffect, "reads"],
    ["idempotent writer service", IdempotentWriterService, "writes-idempotent"],
    ["db writer service", TrustedDbWriterHidingFence, "writes-db"],
    ["external writer service", ExternalWriterService, "writes-external"],
    ["reading A2A peer", ReadingA2APeer, "reads"],
    ["default A2A peer", RuleA2AAgent, "writes-external"],
    ["reading MCP server", ReadingMcpServer, "reads"],
    ["default MCP server", PortMcpServer, "writes-external"],
    ["declared reading port", DeclaredReadingPort, "reads"],
    ["declared writing port", DeclaredWritingPort, "writes-db"],
    ["undecorated class", ReachUndecorated, undefined],
  ])("declaredEffectOf(%s) returns %s", (_label, token, expected) => {
    expect(declaredEffectOf(token)).toBe(expected);
  });

  it("effectOf trusts a declared reading service, port or port implementation without walking its hidden deps", () => {
    expect(effectOf(UsesTrustedReader, [])).toBeUndefined();
    expect(effectOf(UsesDeclaredReadingPort, [])).toBeUndefined();
    expect(effectOf(UsesDeclaredReadingPort, [ReachWritingPortImpl])).toBeUndefined();
    expect(effectOf(UsesDeclaredWritingPort, [])).toBe(DeclaredWritingPort);
    expect(effectOf(UsesMultiEffectPort, [TrustedReaderPortImpl])).toBeUndefined();
    expect(effectOf(UsesMultiEffectPort, [TrustedReaderPortImpl, UndeclaredPortImpl])).toBe(
      Idempotency,
    );
  });

  it.each<readonly [string, Token, readonly Class[], readonly Token[]]>([
    ["harmless chain", ReachViaHarmless, [], []],
    ["cycle of deps", LoopService, [], []],
    ["core clock and subclass", ReachUsesOwnClock, [], []],
    ["trusted reading service hiding Idempotency", UsesTrustedReader, [], []],
    ["unbound declared reading port", UsesDeclaredReadingPort, [], []],
    [
      "declared reading port with writing impl",
      UsesDeclaredReadingPort,
      [ReachWritingPortImpl],
      [],
    ],
    ["declared writing port", UsesDeclaredWritingPort, [], [DeclaredWritingPort]],
    [
      "trusted writing service stops before its own deps",
      UsesTrustedDbWriter,
      [],
      [TrustedDbWriterHidingFence],
    ],
    ["unbound undecorated port fails closed", ReachUsesPort, [], [ReachPort]],
    ["bound harmless port", ReachUsesPort, [ReachHarmlessPortImpl], []],
    ["bound undeclared writing port impl", ReachUsesPort, [ReachWritingPortImpl], [Idempotency]],
    ["port with trusted reading impl only", UsesMultiEffectPort, [TrustedReaderPortImpl], []],
    [
      "port with direct effect, trusted reading and undeclared writing impls",
      UsesMultiEffectPort,
      [DirectEffectPortImpl, TrustedReaderPortImpl, UndeclaredPortImpl],
      [DirectEffectPortImpl, Idempotency],
    ],
    [
      "multiple effects in order met, each once",
      UsesManyEffects,
      [],
      [Idempotency, FencedEffectRepository, RuleA2AAgent],
    ],
  ])("effectsOf(%s) finds the exact ordered effect tokens", (_label, token, bound, expected) => {
    expect(effectsOf(token, bound)).toEqual(expected);
  });
});

@Injectable({
  deps: [Idempotency],
  effect: "writes-idempotent",
  reason: "fences writes with Idempotency",
})
class SelfFencedInjectable {}

@Port(
  asFixture<PortEffectOptions>({
    effect: "writes-idempotent",
    reason: "fences writes with Idempotency",
    fenced: true,
  }),
)
abstract class SelfFencedPort {
  abstract act(): void;
}

@Port({
  effect: "writes-idempotent",
  reason: "SQL UPSERT by client key",
})
abstract class LeafIdempotentPort {
  abstract act(): void;
}

@Port(
  asFixture<PortEffectOptions>({
    effect: "reads",
    fenced: true,
  }),
)
abstract class MalformedReadsFencedPort {
  abstract read(): void;
}

@Injectable({
  injectAs: [MultiEffectPort],
  deps: [Idempotency],
  effect: "writes-idempotent",
  reason: "self-fenced impl of undecorated port",
})
class SelfFencedUndecoratedPortImpl implements MultiEffectPort {
  act(): void {
    return undefined;
  }
}

const allReadTools = {
  read_a: { output: WorkflowFinishTextDto },
  read_b: { output: WorkflowFinishTextDto },
};

@McpServer({
  name: "all-reads-tools-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: allReadTools,
  toolEffects: { read_a: "reads", read_b: "reads" },
})
class AllReadsByToolEffectsMcp extends McpServerClient<typeof allReadTools> {}

@McpServer({
  name: "mixed-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: allReadTools,
  toolEffects: { read_a: "reads" },
})
class MixedByToolEffectsMcp extends McpServerClient<typeof allReadTools> {}

@McpServer({
  name: "reads-overridden-to-writes-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: allReadTools,
  effect: "reads",
  toolEffects: { read_a: "writes-external", read_b: "writes-external" },
})
class AllOverriddenWritesMcp extends McpServerClient<typeof allReadTools> {}

@McpServer({
  name: "reads-overridden-to-idempotent-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: { put_a: { output: WorkflowFinishTextDto } },
  effect: "reads",
  toolEffects: { put_a: "writes-idempotent" },
})
class AllOverriddenIdempotentMcp extends McpServerClient<{
  readonly put_a: { readonly output: typeof WorkflowFinishTextDto };
}> {}

@Injectable({ deps: [SelfFencedInjectable] })
class UsesSelfFencedInjectable {}

@Injectable({ deps: [SelfFencedPort] })
class UsesSelfFencedPort {}

@Injectable({ deps: [LeafIdempotentPort] })
class UsesLeafIdempotentPort {}

@Injectable({ deps: [IdempotentWriterService] })
class UsesLeafIdempotentService {}

@Injectable({ deps: [MalformedReadsFencedPort] })
class UsesMalformedReadsFencedPort {}

@Injectable({ deps: [AllReadsByToolEffectsMcp] })
class UsesAllReadsByToolEffectsMcp {}

@Injectable({ deps: [MixedByToolEffectsMcp] })
class UsesMixedByToolEffectsMcp {}

@Injectable({ deps: [AllOverriddenWritesMcp] })
class UsesAllOverriddenWritesMcp {}

@Port(
  asFixture<PortEffectOptions>({
    effect: "writes-db",
    fenced: true,
  }),
)
abstract class MalformedWritesDbFencedPort {
  abstract save(): void;
}

@Injectable({
  deps: [Idempotency],
  effect: "writes-db",
})
class DbServiceWithIdempotency {
  save(): void {
    return undefined;
  }
}

@McpServer({
  name: "empty-tools-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: {},
})
class EmptyToolsMcp extends McpServerClient<Record<string, never>> {}

const protoAndReadTools = {
  toString: { output: WorkflowFinishTextDto },
  read_a: { output: WorkflowFinishTextDto },
};

@McpServer({
  name: "idempotent-plus-external-mcp",
  transport: McpTransport.Stdio,
  command: "unused",
  tools: allReadTools,
  toolEffects: { read_a: "writes-idempotent", read_b: "writes-external" },
})
class IdempotentPlusExternalMcp extends McpServerClient<typeof allReadTools> {}

@McpServer(
  asFixture<Parameters<typeof McpServer>[0]>({
    name: "proto-tool-mcp",
    transport: McpTransport.Stdio,
    command: "unused",
    tools: protoAndReadTools,
    toolEffects: { read_a: "reads" },
  }),
)
class ProtoToolMcp extends McpServerClient<typeof protoAndReadTools> {}

@Injectable({ deps: [MalformedWritesDbFencedPort] })
class UsesMalformedWritesDbFencedPort {}

@Injectable({ deps: [DbServiceWithIdempotency] })
class UsesDbServiceWithIdempotency {}

describe("#1459 Decision 146: self-fenced writes-idempotent and MCP toolEffects reach", () => {
  it("effectsOf adds both the token and Idempotency for self-fenced writes-idempotent, and keeps leaf writes-idempotent strict", () => {
    expect(effectsOf(UsesSelfFencedInjectable, [])).toEqual([SelfFencedInjectable, Idempotency]);
    expect(effectsOf(UsesSelfFencedPort, [])).toEqual([SelfFencedPort, Idempotency]);
    expect(effectsOf(UsesMultiEffectPort, [SelfFencedUndecoratedPortImpl])).toEqual([
      SelfFencedUndecoratedPortImpl,
      Idempotency,
    ]);
    expect(effectsOf(UsesLeafIdempotentPort, [])).toEqual([LeafIdempotentPort]);
    expect(effectsOf(UsesLeafIdempotentService, [])).toEqual([IdempotentWriterService]);
    expect(effectsOf(UsesMalformedReadsFencedPort, [])).toEqual([]);
    expect(effectsOf(UsesMalformedWritesDbFencedPort, [])).toEqual([MalformedWritesDbFencedPort]);
    expect(effectsOf(UsesDbServiceWithIdempotency, [])).toEqual([DbServiceWithIdempotency]);
  });

  it("declaredEffectOf, isMixedMcpServer and effectsOf classify all-reads, mixed, empty and all-writes MCP servers", () => {
    expect(declaredEffectOf(AllReadsByToolEffectsMcp)).toBe("reads");
    expect(declaredEffectOf(EmptyToolsMcp)).toBe("writes-external");
    expect(declaredEffectOf(MixedByToolEffectsMcp)).toBe("writes-external");
    expect(declaredEffectOf(AllOverriddenWritesMcp)).toBe("writes-external");
    expect(declaredEffectOf(AllOverriddenIdempotentMcp)).toBe("writes-idempotent");
    expect(declaredEffectOf(IdempotentPlusExternalMcp)).toBe("writes-external");
    expect(declaredEffectOf(ProtoToolMcp)).toBe("writes-external");
    expect(isMixedMcpServer(MixedByToolEffectsMcp)).toBe(true);
    expect(isMixedMcpServer(AllReadsByToolEffectsMcp)).toBe(false);
    expect(isMixedMcpServer(AllOverriddenWritesMcp)).toBe(false);
    expect(isMixedMcpServer(EmptyToolsMcp)).toBe(false);
    expect(isMixedMcpServer(SelfFencedInjectable)).toBe(false);
    expect(effectsOf(UsesAllReadsByToolEffectsMcp, [])).toEqual([]);
    expect(effectOf(UsesAllReadsByToolEffectsMcp, [])).toBeUndefined();
    expect(effectsOf(UsesMixedByToolEffectsMcp, [])).toEqual([MixedByToolEffectsMcp]);
    expect(effectsOf(UsesAllOverriddenWritesMcp, [])).toEqual([AllOverriddenWritesMcp]);
  });
});
