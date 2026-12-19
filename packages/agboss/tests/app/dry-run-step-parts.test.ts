/**
 * #1620 AC1, AC2 — how a tool and an action become a dry-run step: their declared effect, whether their class allows
 * ambient effects, their own `simulate` called on themselves, how their answers are checked and synthesized.
 */
import { describe, expect, it, vi } from "vitest";
import { AllowAmbientEffects, AllowInProcessState } from "../../src/components/allowances.js";
import { dryToolOf } from "../../src/components/dry-tool.js";
import { dryActionOf } from "../../src/flow/runtime/runners/dry-action.js";
import { Text } from "../../src/dto/index.js";
import { ToolRefusal } from "../../src/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inStep } from "../helpers/in-step.js";

class OutDto {
  @Text({ prompt: "an answer" })
  answer!: string;
}

@AllowAmbientEffects({ reason: "posts to a webhook" })
class Ambient {
  readonly label = "ambient";
  execute = vi.fn(() => "ran");
  simulate(): string {
    return `simulated by ${this.label}`;
  }
}

@AllowInProcessState({ reason: "keeps a counter" })
class Stateful {
  execute = vi.fn(() => "ran");
}

const meta = asFixture<Parameters<typeof dryToolOf>[1]>({
  name: "t",
  effect: "idempotent",
  output: OutDto,
});

describe("#1620 a tool as a dry-run step", () => {
  it("AC1: it is the tool by its name and effect, running the handler's execute with the input", async () => {
    const handler = new Stateful();

    const step = dryToolOf(handler, meta, { id: 1 });

    expect(step).toMatchObject({
      kind: "tool",
      name: "t",
      effect: "idempotent",
      ambient: false,
      input: { id: 1 },
    });
    expect(step.component).toBe(Stateful);
    expect(step.simulate).toBeUndefined();
    expect(await inStep(() => step.execute())).toBe("ran");
    expect(handler.execute).toHaveBeenCalledWith({ id: 1 });
  });

  it("AC1: only the ambient-effects allowance makes it ambient", () => {
    expect(dryToolOf(new Ambient(), meta, 1).ambient).toBe(true);
    expect(dryToolOf(new Stateful(), meta, 1).ambient).toBe(false);
    expect(
      dryToolOf(
        new (class Plain {
          execute = () => 1;
        })(),
        meta,
        1,
      ).ambient,
    ).toBe(false);
  });

  it("AC2: its simulate is called on the tool itself", () => {
    const step = dryToolOf(new Ambient(), meta, 1);

    expect(step.simulate?.(1 as never)).toBe("simulated by ambient");
  });

  it("AC2: an answer is checked against the output, a refusal is no answer to check, a guide is taken off first", () => {
    const step = dryToolOf(new Stateful(), meta, 1);

    expect(() => {
      step.check({ answer: "ok" });
    }).not.toThrow();
    expect(() => {
      step.check({ answer: 1 });
    }).toThrow();
    expect(() => {
      step.check(ToolRefusal.of({ reason: "no" }));
    }).not.toThrow();
  });

  it("AC2: it is synthesized from its output and seeded by its name", () => {
    const first = dryToolOf(new Stateful(), meta, 1).synthesize();
    const other = dryToolOf(new Stateful(), asFixture({ ...meta, name: "u" }), 1).synthesize();

    expect(first).toEqual({ answer: expect.any(String) });
    expect(first).not.toEqual(other);
  });
});

describe("#1620 an action as a dry-run step", () => {
  const node = (component: object) =>
    asFixture<Parameters<typeof dryActionOf>[0]>({ id: "a", component });
  const make = (instance: object, output: unknown, component: object = Stateful) =>
    dryActionOf(
      node(component),
      "a",
      "idempotent",
      asFixture<Parameters<typeof dryActionOf>[3]>(instance),
      { id: 1 },
      output as never,
      vi.fn(),
    );

  it("AC1: it is the action by its name and declared effect, running execute with its fields", async () => {
    const instance = { execute: vi.fn(() => "ran") };

    const step = make(instance, OutDto);

    expect(step).toMatchObject({
      kind: "action",
      name: "a",
      effect: "idempotent",
      ambient: false,
      input: { id: 1 },
    });
    expect(step.component).toBe(Stateful);
    expect(step.simulate).toBeUndefined();
    expect(await inStep(() => step.execute())).toBe("ran");
    expect(instance.execute).toHaveBeenCalledWith({ id: 1 });
  });

  it("AC1: only the ambient-effects allowance makes its component ambient", () => {
    expect(make({ execute: vi.fn() }, OutDto, Ambient).ambient).toBe(true);
    expect(make({ execute: vi.fn() }, OutDto, Stateful).ambient).toBe(false);
  });

  it("AC2: its simulate is called on the action itself", () => {
    const instance = {
      label: "mine",
      execute: vi.fn(),
      simulate(this: { label: string }) {
        return `sim ${this.label}`;
      },
    };

    expect(make(instance, OutDto).simulate?.({} as never)).toBe("sim mine");
  });

  it("AC2: it is checked by the runner's check, synthesized from its output; no output is no value", () => {
    const check = vi.fn();
    const step = dryActionOf(
      node(Stateful),
      "a",
      undefined,
      asFixture({ execute: vi.fn() }),
      {},
      OutDto,
      check,
    );

    step.check(5);

    expect(check).toHaveBeenCalledWith(5);
    expect(step.effect).toBeUndefined();
    expect(step.synthesize()).toEqual({ answer: expect.any(String) });
    expect(make({ execute: vi.fn() }, undefined).synthesize()).toBeUndefined();
  });
});
