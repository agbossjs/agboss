/**
 * Tenant scope for tokens, key surrogates, and observed values: `inTenantOf` reads only a string `tenantId`
 * off a non-null object, `workTenantId` prefers a frame opened inside a scope over the scope itself, and
 * `eventMaskOf` runs the mask in the tenant named by the event.
 */
import { describe, expect, it } from "vitest";
import { outsideStepLocals } from "../../src/core/step-local.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import {
  eventMaskOf,
  inTenant,
  inTenantOf,
  workTenantId,
} from "../../src/flow/context/tenant-scope.js";
import { testFrame } from "../helpers/frame.js";

describe("tenant-scope", () => {
  it("inTenantOf enters the string tenantId of a non-null object and ignores everything else", () => {
    expect(inTenantOf({ tenantId: "t-event" }, () => workTenantId())).toBe("t-event");

    inTenant("t-outer", () => {
      for (const subject of [
        null,
        undefined,
        "t-string",
        42,
        { other: "t-other" },
        { "": "t-empty" },
        { tenantId: 42 },
        { tenantId: undefined },
      ]) {
        expect(inTenantOf(subject, () => workTenantId())).toBe("t-outer");
      }
    });
  });

  it("workTenantId uses a scope when no frame is active, and prefers a frame opened inside the scope", async () => {
    expect(workTenantId()).toBe("");
    expect(inTenant("t-scope", () => workTenantId())).toBe("t-scope");

    const base = testFrame();
    const inner = {
      ...base,
      execution: { ...base.execution, tenant: { tenantId: "t-frame" } },
    } as typeof base;
    const seen = await inTenant("t-outer", () =>
      runInFrame(inner, () => Promise.resolve(workTenantId())),
    );
    expect(seen).toBe("t-frame");

    const escaped = await runInFrame(inner, () =>
      inTenant("t-nested", () => Promise.resolve(outsideStepLocals(() => workTenantId()))),
    );
    expect(escaped).toBe("t-nested");
  });

  it("eventMaskOf runs the mask under the tenant named by the event", async () => {
    const mask = eventMaskOf({
      value: (event) => Promise.resolve({ tenant: workTenantId(), event }),
    });

    await expect(mask({ tenantId: "t-ev", payload: "x" })).resolves.toEqual({
      tenant: "t-ev",
      event: { tenantId: "t-ev", payload: "x" },
    });
  });
});
