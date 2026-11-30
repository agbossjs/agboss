/**
 * #1356 (shard `assembly-infra`): the tenant gate of an application's `App` — each call that needs a tenant is refused
 * before it reaches the app, and passes with its own arguments when it names one.
 */
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import { checkedTenant, TenantOperation } from "../../src/app/tenant-gate.js";
import { tenantGated } from "../../src/application/tenant-gated-app.js";

const NAMES = [
  "execute",
  "resume",
  "cancel",
  "stop",
  "pause",
  "unpause",
  "setPauseTimeout",
  "reassignPause",
  "getExecution",
  "getStatusHistory",
  "listExecutions",
  "listPauses",
  "auditLogOf",
  "outboundCallsOf",
  "pendingOutboundCallsOf",
] as const;

/** An app whose every call records its arguments and answers its own name. */
function recordingApp() {
  const calls: { name: string; args: unknown[] }[] = [];
  const app: Record<string, unknown> = { untouched: "kept" };
  for (const name of NAMES)
    app[name] = async (...args: unknown[]) => {
      await Promise.resolve();
      calls.push({ name, args });
      return `${name}-answer`;
    };
  return { app: app as unknown as AnyTenantApp, calls };
}

const rejection = async (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

/** Each call, made with the tenant `tenant` (or none) in the place it is read. */
const invoke = (gated: AnyTenantApp, name: (typeof NAMES)[number], tenant: unknown) => {
  const any = gated as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const options = tenant === undefined ? undefined : { tenantId: tenant };
  switch (name) {
    case "execute":
      return any.execute?.(
        "start",
        {},
        tenant === undefined ? {} : { tenant: { tenantId: tenant } },
      );
    case "resume":
    case "setPauseTimeout":
    case "reassignPause":
    case "listExecutions":
    case "listPauses":
    case "pendingOutboundCallsOf":
      return any[name]?.({ ...options, id: 1 }, options);
    case "auditLogOf":
    case "outboundCallsOf":
      return any[name]?.({ ...options, root: "r" });
    default:
      return any[name]?.("thread-1", options);
  }
};

describe("#1356: a gated app refuses each call that names no tenant", () => {
  it.each(NAMES)("%s", async (name) => {
    const { app, calls } = recordingApp();
    const gated = tenantGated(true, app);

    const error = await rejection(invoke(gated, name, undefined));

    expect(error).toBeInstanceOf(ValidationError.TenantRequired);
    expect(error).toMatchObject({ code: "validation.tenant-required", operation: name });
    expect(calls).toEqual([]);
  });

  it.each(NAMES)(
    "%s passes with a tenant, to the app, and answers what it answered",
    async (name) => {
      const { app, calls } = recordingApp();
      const gated = tenantGated(true, app);

      expect(await invoke(gated, name, "acme")).toBe(`${name}-answer`);
      expect(calls.map((call) => call.name)).toEqual([name]);
    },
  );

  it("an `execute` with no options, a null tenant or none refuses; a tenant that is no text refuses", async () => {
    const { app } = recordingApp();
    const gated = tenantGated(true, app);
    const execute = (...options: unknown[]) =>
      (gated.execute as unknown as (...args: unknown[]) => Promise<unknown>)("s", {}, ...options);

    for (const options of [
      [],
      [{}],
      [{ tenant: null }],
      [{ tenant: "acme" }],
      [{ tenant: { tenantId: 5 } }],
    ])
      expect(await rejection(execute(...options))).toBeInstanceOf(ValidationError.TenantRequired);
  });

  it("a call whose options are null or no object refuses too", async () => {
    const { app } = recordingApp();
    const gated = tenantGated(true, app);

    for (const options of [null, "acme", 7, {}])
      expect(
        await rejection(
          (gated.cancel as unknown as (...a: unknown[]) => Promise<unknown>)("t", options),
        ),
      ).toBeInstanceOf(ValidationError.TenantRequired);
  });

  it("a listing across tenants needs none, and anything but `true` does", async () => {
    const { app, calls } = recordingApp();
    const gated = tenantGated(true, app);

    expect(await gated.listExecutions({ allTenants: true } as never)).toBe("listExecutions-answer");
    expect(await gated.listPauses({ allTenants: true } as never)).toBe("listPauses-answer");
    expect(calls.map((call) => call.name)).toEqual(["listExecutions", "listPauses"]);
    for (const allTenants of [false, "true", 1])
      expect(await rejection(gated.listExecutions({ allTenants } as never))).toBeInstanceOf(
        ValidationError.TenantRequired,
      );
    expect(await rejection(gated.listPauses(undefined as never))).toBeInstanceOf(
      ValidationError.TenantRequired,
    );
  });

  it("passes every argument on as given and keeps what it does not gate", async () => {
    const { app, calls } = recordingApp();
    const gated = tenantGated(true, app);
    const options = { tenantId: "acme", more: 1 };

    await gated.stop("t-1", options as never);
    await gated.pause("t-2", options as never);
    await gated.unpause("t-3", options as never);

    expect(calls).toEqual([
      { name: "stop", args: ["t-1", options] },
      { name: "pause", args: ["t-2", options] },
      { name: "unpause", args: ["t-3", options] },
    ]);
    expect((gated as unknown as { untouched: string }).untouched).toBe("kept");
  });

  it("an application without a tenantContext is passed through as it is", () => {
    const { app } = recordingApp();

    expect(tenantGated(false, app)).toBe(app);
  });
});

describe("#1356: checkedTenant", () => {
  it("names how to pass the tenant", () => {
    let error: unknown;
    try {
      checkedTenant(true, TenantOperation.Pause, undefined);
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toMatchObject({
      operation: "pause",
      help: "pass { tenantId } to app.pause(): the application declares a tenantContext, so no call defaults to another tenant",
    });
  });

  it("returns the tenant named, or none for an application with no tenantContext", () => {
    expect(checkedTenant(true, TenantOperation.Pause, "acme")).toBe("acme");
    expect(checkedTenant(false, TenantOperation.Pause, undefined)).toBeUndefined();
    expect(checkedTenant(false, TenantOperation.Pause, "acme")).toBe("acme");
    expect(checkedTenant(false, TenantOperation.Pause, 5)).toBeUndefined();
  });
});
