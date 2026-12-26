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
  "steer",
  "setPauseTimeout",
  "reassignPause",
  "getExecution",
  "getStatusHistory",
  "recordFeedback",
  "fork",
  "listExecutions",
  "listPauses",
  "listHeld",
  "liftHold",
  "cancelHeld",
  "eraseData",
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
  const gated: AnyTenantApp = app as never;
  return { app: gated, calls };
}

const rejection = async (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

type Call = (...args: unknown[]) => Promise<unknown>;
/** A call of `gated` by name, with arguments the types do not allow. */
const callOf = (gated: AnyTenantApp, name: string): Call => {
  const found: Call = Reflect.get(gated, name);
  return found;
};
const POINT_WITH_REQUEST = new Set<string>([
  "resume",
  "setPauseTimeout",
  "reassignPause",
  "recordFeedback",
  "fork",
  "listExecutions",
  "listPauses",
  "listHeld",
  "liftHold",
  "cancelHeld",
  "eraseData",
  "pendingOutboundCallsOf",
]);
const TREE_READS = new Set<string>(["auditLogOf", "outboundCallsOf"]);

/** Each call, made with the tenant `tenant` (or none) in the place it is read. */
const invoke = (gated: AnyTenantApp, name: (typeof NAMES)[number], tenant: unknown) => {
  const calls: Record<string, Call> = gated as never;
  const call = Reflect.get(calls, name);
  const options = tenant === undefined ? undefined : { tenantId: tenant };
  if (name === "execute")
    return call("start", {}, tenant === undefined ? {} : { tenant: { tenantId: tenant } });
  if (POINT_WITH_REQUEST.has(name)) return call({ ...options, id: 1 }, options);
  if (TREE_READS.has(name)) return call({ ...options, root: "r" });
  return call("thread-1", options);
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
    const execute = (...options: unknown[]) => callOf(gated, "execute")("s", {}, ...options);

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
      expect(await rejection(callOf(gated, "cancel")("t", options))).toBeInstanceOf(
        ValidationError.TenantRequired,
      );
  });

  it("a listing or hold operation across tenants needs none, and anything but `true` does", async () => {
    const { app, calls } = recordingApp();
    const gated = tenantGated(true, app);
    const crossTenantOps = [
      "listExecutions",
      "listPauses",
      "listHeld",
      "liftHold",
      "cancelHeld",
    ] as const;

    for (const op of crossTenantOps) {
      expect(await callOf(gated, op)({ allTenants: true })).toBe(`${op}-answer`);
      for (const allTenants of [false, "true", 1])
        expect(await rejection(callOf(gated, op)({ allTenants }))).toBeInstanceOf(
          ValidationError.TenantRequired,
        );
      expect(await rejection(callOf(gated, op)(undefined))).toBeInstanceOf(
        ValidationError.TenantRequired,
      );
    }
    expect(calls.map((call) => call.name)).toEqual([...crossTenantOps]);
  });

  it("passes every argument on as given and keeps what it does not gate", async () => {
    const { app, calls } = recordingApp();
    const gated = tenantGated(true, app);
    const options = { tenantId: "acme", more: 1 };
    const selection = { tenantId: "acme", subjectId: "u-1" };
    const eraseOptions = { reason: "erasure" };

    await gated.stop("t-1", options);
    await gated.pause("t-2", options);
    await gated.unpause("t-3", options);
    await callOf(gated, "steer")("t-4", options);
    await callOf(gated, "eraseData")(selection, eraseOptions);

    expect(calls).toEqual([
      { name: "stop", args: ["t-1", options] },
      { name: "pause", args: ["t-2", options] },
      { name: "unpause", args: ["t-3", options] },
      { name: "steer", args: ["t-4", options] },
      { name: "eraseData", args: [selection, eraseOptions] },
    ]);
    expect(Reflect.get(gated, "untouched") as unknown).toBe("kept");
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

describe("#1613: watching an execution is gated by its tenant, as a rejection of the first read", () => {
  const watcher = () => {
    const seen: unknown[][] = [];
    const app = {
      watchExecution: async function* (...args: unknown[]) {
        await Promise.resolve();
        seen.push(args);
        yield "event-1";
      },
    };
    return { seen, gated: tenantGated(true, app as never) };
  };

  it("with no tenant it refuses at the first read and asks the app for nothing", async () => {
    const { gated, seen } = watcher();

    const error = await rejection(
      (async () => {
        const got: unknown[] = [];
        for await (const event of gated.watchExecution("e1")) got.push(event);
      })(),
    );

    expect(error).toBeInstanceOf(ValidationError.TenantRequired);
    expect(error).toMatchObject({ operation: "watchExecution" });
    expect(seen).toEqual([]);
  });

  it("with a tenant it yields what the app yields, with its own arguments", async () => {
    const { gated, seen } = watcher();
    const options = { tenantId: "acme", afterSequence: 3 };
    const got: unknown[] = [];

    for await (const event of gated.watchExecution("e1", options)) got.push(event);

    expect(got).toEqual(["event-1"]);
    expect(seen).toEqual([["e1", options]]);
  });
});
