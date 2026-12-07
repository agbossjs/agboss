// #1459 part B: the statement of a service, a port, a token, an MCP server and an A2A agent.
import { describe, expectTypeOf, it } from "vitest";
import { Injectable } from "../../src/components/decorators.js";
import { InjectionToken } from "../../src/components/injection.js";
import { Port } from "../../src/components/port.js";
import type {
  ExternalEffectOptions,
  PortEffectOptions,
  ServiceEffectClass,
  ServiceEffectOptions,
} from "../../src/components/service-effect.js";
import { AllowAmbientEffects, AllowInProcessState } from "../../src/components/allowances.js";

describe("#1459: the effect of a service", () => {
  it("is one of five classes; writes-idempotent needs a reason, no other takes one", () => {
    expectTypeOf<ServiceEffectClass>().toEqualTypeOf<
      "pure" | "reads" | "writes-idempotent" | "writes-db" | "writes-external"
    >();
    expectTypeOf<ServiceEffectOptions["effect"]>().toEqualTypeOf<ServiceEffectClass | undefined>();
    Injectable({ effect: "reads" });
    Injectable({ effect: "writes-idempotent", reason: "SQL ON CONFLICT DO NOTHING" });
    Injectable();
    // @ts-expect-error — writes-idempotent needs a reason
    Injectable({ effect: "writes-idempotent" });
    // @ts-expect-error — a reason belongs to writes-idempotent
    Injectable({ effect: "reads", reason: "why" });
    // @ts-expect-error — not one of the five
    Injectable({ effect: "writes" });
  });

  it("an MCP server or an A2A agent never writes the application's own database", () => {
    expectTypeOf<ExternalEffectOptions["effect"]>().toEqualTypeOf<
      "reads" | "writes-external" | "writes-idempotent" | undefined
    >();
  });

  it("a port and a token take the same statement, and only a writes-idempotent port may set fenced: true", () => {
    Port({ effect: "writes-db" });
    Port({ effect: "writes-idempotent", reason: "Idempotency.sendOnce" });
    Port({ effect: "writes-idempotent", reason: "Idempotency.sendOnce", fenced: true });
    expectTypeOf<
      Extract<PortEffectOptions, { effect: "writes-idempotent" }>["fenced"]
    >().toEqualTypeOf<true | undefined>();
    // @ts-expect-error — a port says its effect
    Port({});
    // @ts-expect-error — writes-idempotent needs a reason
    Port({ effect: "writes-idempotent" });
    // @ts-expect-error — fenced belongs only to writes-idempotent
    Port({ effect: "reads", fenced: true });
    // @ts-expect-error — fenced belongs only to writes-idempotent
    Port({ effect: "writes-db", fenced: true });
    // @ts-expect-error — fenced is true when set
    Port({ effect: "writes-idempotent", reason: "r", fenced: false });
    // @ts-expect-error — @Injectable detects self-fencing from Idempotency in deps, not fenced
    Injectable({ effect: "writes-idempotent", reason: "r", fenced: true });
    expectTypeOf(new InjectionToken<string>("t", { effect: "reads" })).toEqualTypeOf<
      InjectionToken<string>
    >();
    // @ts-expect-error — writes-idempotent needs a reason
    new InjectionToken<string>("t", { effect: "writes-idempotent" });
    // @ts-expect-error — InjectionToken takes no fenced option
    new InjectionToken<string>("t", { effect: "writes-idempotent", reason: "r", fenced: true });
  });

  it("an allowance takes a reason", () => {
    AllowAmbientEffects({ reason: "a health probe" });
    // @ts-expect-error — a reason is required
    AllowAmbientEffects({});
  });

  it("the in-process-state allowance takes a reason, the same grammar (#1460)", () => {
    AllowInProcessState({ reason: "a per-instance memo of a pure lookup" });
    // @ts-expect-error — a reason is required
    AllowInProcessState({});
    // @ts-expect-error — nothing but a reason
    AllowInProcessState({ reason: "r", extra: true });
  });
});
