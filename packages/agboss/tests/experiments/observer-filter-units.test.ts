/** What an `@Observer({ workflows, agents, includeShadows })` is told of: the events of what it names, and of all when it names none. */
import { describe, expect, it } from "vitest";
import { includesShadows, isWanted } from "../../src/core/observer-filter.js";
import type { ExecutionObserver } from "../../src/core/observer-hooks.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { Observer } from "../../src/index.js";
import { Worker, workflowWith } from "../core/observers/fixture.js";

const Named = workflowWith("named-workflow");

@Observer()
class All {}

@Observer({ workflows: [Named] })
class OfWorkflow {}

@Observer({ agents: [Worker], includeShadows: true })
class OfAgent {}

@Observer({ workflows: [Named], agents: [Worker] })
class OfBoth {}

class Undecorated {
  readonly isObserver = false;
}

const inNamed = { workflow: { name: "named-workflow" } };
const inOther = { workflow: { name: "other-workflow" } };
const ofWorker = { agent: "worker-agent" };

/** Asked twice: the filter is made once and kept. */
function asked(Type: new () => object, event: object): boolean {
  const observer: ExecutionObserver = new Type();
  const first = isWanted(observer, event);
  expect(isWanted(observer, event)).toBe(first);
  return first;
}

describe("an observer with no filter", () => {
  it.each([All, Undecorated])("is told of everything (%o)", (Type) => {
    for (const event of [{}, inOther, { agent: "other-agent" }])
      expect(asked(Type, event)).toBe(true);
  });
});

describe("an observer of a workflow", () => {
  it("is told of that workflow's events alone, whether they carry its record or its name", () => {
    expect(asked(OfWorkflow, inNamed)).toBe(true);
    expect(asked(OfWorkflow, { workflow: "named-workflow" })).toBe(true);
    expect(asked(OfWorkflow, { ...inNamed, agent: "other-agent" })).toBe(true);
    expect(asked(OfWorkflow, inOther)).toBe(false);
    expect(asked(OfWorkflow, { workflow: "other-workflow" })).toBe(false);
    expect(asked(OfWorkflow, {})).toBe(false);
  });
});

describe("an observer of an agent", () => {
  const step = (kind: ComponentKind, name = "worker-agent") => ({
    step: { component: { kind, name } },
  });

  it("is told of that agent's events, by the name on them or by their step", () => {
    expect(asked(OfAgent, ofWorker)).toBe(true);
    expect(asked(OfAgent, { ...ofWorker, ...inOther })).toBe(true);
    expect(asked(OfAgent, step(ComponentKind.Agent))).toBe(true);
    expect(asked(OfAgent, { agent: undefined, ...step(ComponentKind.Agent) })).toBe(true);
    expect(asked(OfAgent, { ...step(ComponentKind.Agent), agent: "other-agent" })).toBe(false);
  });

  it("is told of no other's", () => {
    expect(asked(OfAgent, { agent: "other-agent" })).toBe(false);
    expect(asked(OfAgent, step(ComponentKind.Agent, "other-agent"))).toBe(false);
    expect(asked(OfAgent, step(ComponentKind.Workflow))).toBe(false);
    expect(asked(OfAgent, { agent: 7 })).toBe(false);
    expect(asked(OfAgent, {})).toBe(false);
  });
});

describe("an observer of both", () => {
  it("is told of the events of that agent in that workflow", () => {
    expect(asked(OfBoth, { ...inNamed, ...ofWorker })).toBe(true);
    expect(asked(OfBoth, { ...inOther, ...ofWorker })).toBe(false);
    expect(asked(OfBoth, { ...inNamed, agent: "other-agent" })).toBe(false);
  });
});

describe("what an observer asked for", () => {
  it("is read from its class once, not at every event", () => {
    let reads = 0;
    const observer: ExecutionObserver = Object.defineProperty({}, "constructor", {
      get: () => {
        reads += 1;
        return OfWorkflow;
      },
    });
    expect(isWanted(observer, inNamed)).toBe(true);
    expect(isWanted(observer, inOther)).toBe(false);
    expect(reads).toBe(1);
  });

  it("is a shadow's events only when it says so", () => {
    expect([All, Undecorated, OfAgent].map((Type) => includesShadows(new Type()))).toEqual([
      false,
      false,
      true,
    ]);
  });
});
