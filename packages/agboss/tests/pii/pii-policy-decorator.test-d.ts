import { describe, expectTypeOf, it } from "vitest";
import * as core from "../../src/index.js";
import { ExecutionContext, PiiAction, PiiKind, PiiPolicy, type PiiMatch } from "../../src/index.js";

/**
 * #1301: declarative `@PiiPolicy` classes with `refusal(kind)` and custom detector classes with
 * `findMatches(text)` compile without `implements PiiRefusal` / `implements PiiPolicyHandler`,
 * with `deps` injected and method signatures still checked; `PiiRefusalShape` is no longer exported.
 */
describe("#1301: @PiiPolicy decorator typing without implements", () => {
  it("accepts a declarative policy with deps and refusal(kind) without implements PiiRefusal", () => {
    @PiiPolicy({
      rules: [PiiKind.UsSsn.block()],
      deps: [ExecutionContext],
    })
    class DynamicRefusalPolicy {
      constructor(private readonly ctx: ExecutionContext) {}

      refusal(kind: PiiKind): string {
        return `${this.ctx.threadId}: ${kind.id}`;
      }
    }

    @PiiPolicy({
      rules: [PiiKind.PassportNumber.block()],
      deps: [ExecutionContext],
    })
    class AsyncRefusalPolicy {
      constructor(private readonly ctx: ExecutionContext) {}

      refusal(kind: PiiKind): Promise<string> {
        return Promise.resolve(`${this.ctx.threadId}: ${kind.id}`);
      }
    }

    @PiiPolicy({ rules: [PiiKind.Email.mask()] })
    class PlainDeclarativePolicy {}

    expectTypeOf(DynamicRefusalPolicy).toBeConstructibleWith({} as ExecutionContext);
    expectTypeOf(AsyncRefusalPolicy).toBeConstructibleWith({} as ExecutionContext);
    expectTypeOf(PlainDeclarativePolicy).toBeConstructibleWith();
  });

  it("rejects a declarative policy with a wrong refusal signature or wrong constructor dep", () => {
    // @ts-expect-error — refusal must accept PiiKind and return string | Promise<string>
    @PiiPolicy({
      rules: [PiiKind.UsSsn.block()],
      deps: [ExecutionContext],
    })
    class WrongRefusalPolicy {
      constructor(private readonly ctx: ExecutionContext) {}

      refusal(kind: number): number {
        return this.ctx.threadId.length + kind;
      }
    }

    // @ts-expect-error — constructor parameter must match deps: [ExecutionContext]
    @PiiPolicy({
      rules: [PiiKind.UsSsn.block()],
      deps: [ExecutionContext],
    })
    class WrongDepPolicy {
      constructor(private readonly count: number) {}

      refusal(kind: PiiKind): string {
        return `${String(this.count)}: ${kind.id}`;
      }
    }

    expectTypeOf(WrongRefusalPolicy).toBeConstructibleWith({} as ExecutionContext);
    expectTypeOf(WrongDepPolicy).toBeConstructibleWith(0);
  });

  it("accepts a custom detector with deps and findMatches without implements PiiPolicyHandler", () => {
    @PiiPolicy({
      action: PiiAction.tokenize(),
      deps: [ExecutionContext],
    })
    class CustomerIdPolicy {
      constructor(private readonly ctx: ExecutionContext) {}

      findMatches(text: string): readonly PiiMatch[] {
        return text.includes(this.ctx.threadId) ? [{ start: 0, end: 1 }] : [];
      }
    }

    expectTypeOf(CustomerIdPolicy).toBeConstructibleWith({} as ExecutionContext);
  });

  it("rejects a custom detector missing findMatches or with a wrong findMatches signature", () => {
    // @ts-expect-error — custom detector must declare findMatches(text)
    @PiiPolicy({ action: PiiAction.tokenize() })
    class MissingHandlerPolicy {}

    // @ts-expect-error — findMatches must return readonly PiiMatch[] | Promise<readonly PiiMatch[]>
    @PiiPolicy({ action: PiiAction.tokenize() })
    class WrongHandlerPolicy {
      findMatches(text: string): string {
        return text;
      }
    }

    expectTypeOf(MissingHandlerPolicy).toBeConstructibleWith();
    expectTypeOf(WrongHandlerPolicy).toBeConstructibleWith();
  });

  it("no longer exports PiiRefusalShape from @agboss/core or FlowTypes", () => {
    // @ts-expect-error — PiiRefusalShape is inlined in @PiiPolicy and not exported
    expectTypeOf<core.PiiRefusalShape<object>>().toBeUnknown();
    // @ts-expect-error — PiiRefusalShape is removed from FlowTypes too
    expectTypeOf<core.FlowTypes.PiiRefusalShape<object>>().toBeUnknown();
  });
});
