/**
 * #1459: every tool and action declares what a repeat of its step does, and `[effect.*]` checks the
 * statement against what the class reaches through `deps` — each pairing of a class with what it
 * reaches, each problem with its code, and the A2A direct-reply rule reading the same statement.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Idempotency } from "../../src/app/idempotency.js";
import { effectViolations } from "../../src/components/effect-rules.js";
import { FencedEffectRepository } from "../../src/infrastructure/fenced-effect.repository.js";
import { Injectable, Tool } from "../../src/components/decorators.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Agent } from "../../src/flow/decorators/agent.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { inline } from "../../src/index.js";
import { Ttl, seconds, days } from "../../src/units/index.js";
import { onStart } from "../helpers/flow.js";

@WorkflowFinish({
  name: "effect-rule-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class EffectFinish {}

let made = 0;

/** A workflow that runs `nodes` (actions and agents) in order. */
function workflowOf(nodes: readonly { readonly node: Class; readonly agent?: boolean }[]): Class {
  const id = `effect-rule-${String((made += 1))}`;
  @WorkflowStart({ name: `${id}-workflow-start`, description: id, input: WorkflowStartTextDto })
  class Start {}
  let path = onStart(Start);
  for (const { node, agent } of nodes)
    path = agent === true ? path.toAgent(node) : path.toAction(node);
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `${id}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [path.toFinish(EffectFinish)],
  })
  class Made {}
  return Made;
}

const problemsOf = (
  nodes: readonly { readonly node: Class; readonly agent?: boolean }[],
): string[] =>
  effectViolations({
    name: "effect-rule-application",
    workflows: [workflowOf(nodes)],
  } as never).map((found) => `[${found.code}] ${found.message}`);

const codesOf = (nodes: readonly { readonly node: Class; readonly agent?: boolean }[]): string[] =>
  effectViolations({
    name: "effect-rule-application",
    workflows: [workflowOf(nodes)],
  } as never).map((found) => found.code);

@Injectable({ deps: [Idempotency] })
class Writer {}

@Injectable()
class Plain {}

@Action({
  timeout: seconds(30),
  name: "pure-read-action",
  description: "x",
  effect: "read-only",
  deps: [Plain],
})
class PureReadAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "writer-read-action",
  description: "x",
  effect: "read-only",
  deps: [Writer],
})
class WriterReadAction {
  constructor(readonly writer: Writer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "writer-idempotent-action",
  description: "x",
  effect: "idempotent",
  deps: [Writer],
})
class WriterIdempotentAction {
  constructor(readonly writer: Writer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "plain-idempotent-action",
  description: "x",
  effect: "idempotent",
  deps: [Plain],
})
class PlainIdempotentAction {
  constructor(readonly plain: Plain) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "plain-repeat-action",
  description: "x",
  effect: "at-least-once",
  reason: "a duplicate notice is acceptable",
  deps: [Plain],
})
class PlainRepeatAction {
  constructor(readonly plain: Plain) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

/** Decision 89: the fenced-effect store guards a step's local database writes, never a call that leaves. */
@Injectable({ effect: "writes-db" })
class LocalLedger {}

@Injectable({ effect: "writes-external" })
class OutboundMailer {}

const idempotentOver = (name: string, deps: readonly Class[]): Class => {
  @Action({ timeout: seconds(30), name, description: "x", effect: "idempotent", deps: [...deps] })
  class Over {
    execute(): Promise<void> {
      return Promise.resolve();
    }
  }
  return Over;
};

const loose = (options: Record<string, unknown>): never => options as never;

@Action(loose({ timeout: seconds(30), name: "undeclared-action", description: "x" }))
class UndeclaredAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action(
  loose({
    timeout: seconds(30),
    name: "unknown-class-action",
    description: "x",
    effect: "exactly-once",
  }),
)
class UnknownClassAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action(
  loose({
    timeout: seconds(30),
    name: "blank-reason-action",
    description: "x",
    effect: "at-least-once",
    reason: "  ",
  }),
)
class BlankReasonAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action(
  loose({
    timeout: seconds(30),
    name: "reason-on-read-action",
    description: "x",
    effect: "read-only",
    reason: "why",
  }),
)
class ReasonOnReadAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "idempotent-undo-action",
  description: "x",
  effect: "idempotent",
  deps: [Writer],
})
class IdempotentUndoAction {
  constructor(readonly writer: Writer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "repeat-undo-action",
  description: "x",
  effect: "at-least-once",
  reason: "r",
  deps: [Plain],
})
class RepeatUndoAction {
  constructor(readonly plain: Plain) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "does-undo-action",
  description: "x",
  effect: "idempotent",
  deps: [Writer],
  compensateWith: IdempotentUndoAction,
})
class DoesUndoAction {
  constructor(readonly writer: Writer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "bad-undo-action",
  description: "x",
  effect: "idempotent",
  deps: [Writer],
  compensateWith: RepeatUndoAction,
})
class BadUndoAction {
  constructor(readonly writer: Writer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action(
  loose({
    timeout: seconds(30),
    name: "read-with-undo-action",
    description: "x",
    effect: "read-only",
    compensateWith: IdempotentUndoAction,
  }),
)
class ReadWithUndoAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@A2AAgent({ name: "mesh-a2a-agent", url: "https://peer.example", target: { application: "peer" } })
class MeshPeer extends A2AClient {}

@A2AAgent({ name: "foreign-a2a-agent", url: "https://foreign.example" })
class ForeignPeer extends A2AClient {}

@Action({
  timeout: seconds(30),
  name: "mesh-idempotent-action",
  description: "x",
  effect: "idempotent",
  deps: [MeshPeer],
})
class MeshIdempotentAction {
  constructor(readonly peer: MeshPeer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "foreign-idempotent-action",
  description: "x",
  effect: "idempotent",
  deps: [ForeignPeer],
})
class ForeignIdempotentAction {
  constructor(readonly peer: ForeignPeer) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Tool({
  name: "writer-read-tool",
  description: "x",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  deps: [Writer],
})
class WriterReadTool {
  constructor(readonly writer: Writer) {}
  execute(): WorkflowFinishTextDto {
    return { text: "" };
  }
}

@Agent({
  name: "effect-rule-agent",
  description: "x",
  prompt: inline("Answer."),
  model: "x/y",
  tools: [WriterReadTool],
})
class ToolAgent {}

describe("#1459: [effect.*] — a tool or an action against its own statement and what it reaches", () => {
  it("a read-only action over a plain service, an idempotent one over Idempotency and an at-least-once one with a reason pass", () => {
    expect(
      problemsOf([
        { node: PureReadAction },
        { node: WriterIdempotentAction },
        { node: PlainRepeatAction },
      ]),
    ).toEqual([]);
  });

  it("an action with no effect is [effect.undeclared], naming it", () => {
    expect(problemsOf([{ node: UndeclaredAction }])).toEqual([
      '[effect.undeclared] undeclared-action declares no effect — say what a repeat of its step does: effect: "read-only", "idempotent" or "at-least-once" (with a reason)',
    ]);
  });

  it("an unknown class and a reason beside a class that takes none are [effect.invalid]", () => {
    expect(codesOf([{ node: UnknownClassAction }, { node: ReasonOnReadAction }])).toEqual([
      "effect.invalid",
      "effect.invalid",
    ]);
  });

  it("at-least-once with a blank reason is [effect.reason-required]", () => {
    expect(codesOf([{ node: BlankReasonAction }])).toEqual(["effect.reason-required"]);
  });

  it("a read-only action that reaches Idempotency is [effect.read-only-reaches-write], naming what it reaches", () => {
    expect(problemsOf([{ node: WriterReadAction }])).toEqual([
      "[effect.read-only-reaches-write] writer-read-action is read-only but reaches Idempotency, which change things outside the run — declare idempotent or at-least-once",
    ]);
  });

  it("a read-only tool of an agent over a writer fails the same way", () => {
    expect(codesOf([{ node: ToolAgent, agent: true }])).toEqual(["effect.read-only-reaches-write"]);
  });

  it("an idempotent action reaching no Idempotency is [effect.idempotent-unprotected]", () => {
    expect(codesOf([{ node: PlainIdempotentAction }])).toEqual(["effect.idempotent-unprotected"]);
  });

  it("an idempotent action behind a mesh-required AGBoss peer passes; behind a foreign one it fails", () => {
    expect(codesOf([{ node: MeshIdempotentAction }])).toEqual([]);
    expect(codesOf([{ node: ForeignIdempotentAction }])).toEqual(["effect.idempotent-unprotected"]);
  });

  it("the fenced-effect store protects an idempotent step's database writes, not a call that leaves (Decision 89)", () => {
    const fencedLocal = idempotentOver("fenced-local-action", [
      FencedEffectRepository,
      LocalLedger,
    ]);
    const fencedOutbound = idempotentOver("fenced-outbound-action", [
      FencedEffectRepository,
      OutboundMailer,
    ]);
    const guardedOutbound = idempotentOver("guarded-outbound-action", [
      Idempotency,
      OutboundMailer,
    ]);
    const fencedAlone = idempotentOver("fenced-alone-action", [FencedEffectRepository]);

    expect(
      codesOf([{ node: fencedLocal }, { node: fencedAlone }, { node: guardedOutbound }]),
    ).toEqual([]);
    expect(problemsOf([{ node: fencedOutbound }])).toEqual([
      "[effect.idempotent-unprotected] fenced-outbound-action is idempotent but reaches no Idempotency and no mesh A2A agent, and a fenced-effect store protects only the local database — nothing makes its repeat safe; declare at-least-once with a reason or use Idempotency",
    ]);
  });

  it("an undo must be idempotent: an at-least-once one is [effect.undo-not-idempotent]", () => {
    expect(codesOf([{ node: DoesUndoAction }])).toEqual([]);
    expect(codesOf([{ node: BadUndoAction }])).toEqual(["effect.undo-not-idempotent"]);
  });

  it("a read-only action with compensateWith is [effect.read-only-with-undo]", () => {
    expect(codesOf([{ node: ReadWithUndoAction }])).toEqual(["effect.read-only-with-undo"]);
  });

  it("#1620 AC3: a read-only action or tool that declares simulate() is [effect.simulate-on-read-only]", () => {
    @Action({
      timeout: seconds(30),
      name: "read-simulate-action",
      description: "A read-only step with a simulate",
      effect: "read-only",
      input: { message: WorkflowStartTextDto },
      output: WorkflowFinishTextDto,
    })
    class ReadSimulateAction {
      execute(): { text: string } {
        return { text: "a" };
      }

      simulate(): { text: string } {
        return { text: "b" };
      }
    }
    @Action({
      timeout: seconds(30),
      name: "idem-simulate-action",
      description: "A write step with a simulate",
      effect: "at-least-once",
      reason: "a repeat is harmless",
      input: { message: WorkflowStartTextDto },
      output: WorkflowFinishTextDto,
    })
    class WriteSimulateAction {
      execute(): { text: string } {
        return { text: "a" };
      }

      simulate(): { text: string } {
        return { text: "b" };
      }
    }

    expect(problemsOf([{ node: ReadSimulateAction }])).toEqual([
      "[effect.simulate-on-read-only] read-simulate-action is read-only and declares simulate() — read-only steps run live in dryRun; remove simulate() or declare idempotent / at-least-once",
    ]);
    expect(codesOf([{ node: WriteSimulateAction }])).toEqual([]);
  });
});
