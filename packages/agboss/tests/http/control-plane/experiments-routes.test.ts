/**
 * #1665 + #1626: `/control/v1/experiments` reads — authentication, tenant reach (no `*` leak in lists,
 * uniform 404 across missing/foreign/wildcard ids), lightweight find-based auth, and refusal hygiene.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExperimentNotFoundError } from "../../../src/experiments/errors.js";
import type { ExperimentRecord } from "../../../src/experiments/record.js";
import { ExperimentMode } from "../../../src/experiments/types.js";
import {
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "./listener-fixture.js";

const BASE = "/control/v1/experiments";

const recordOf = (more: Partial<ExperimentRecord> = {}): ExperimentRecord => ({
  experimentId: "exp-1",
  name: "canary",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ProfileSplit,
  stickyBy: "thread",
  control: { profile: "base" },
  variants: [{ variantId: "v1", profile: "fast", weightBps: 500, status: "active" }],
  salt: "salt-1",
  slotMap: ["control"],
  status: "active",
  version: 1,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  ...more,
});

const statusOf = (more: Partial<ExperimentRecord> = {}) => ({
  experiment: recordOf(more),
  isStale: false,
  isMonitored: true,
  queued: [],
});

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const read = (path: string, token: string | undefined = TOKENS.viewer) =>
  get(served, `${BASE}${path}`, token);

describe("#1665: reading experiments over /control/v1/experiments", () => {
  it("refuses strangers (401) on every read route and out-of-scope tenants (403) on list", async () => {
    for (const path of ["", "/exp-1", "/exp-1/gate?variant=v1"])
      expect((await get(served, `${BASE}${path}`, undefined)).status).toBe(401);
    const outside = await read("?tenantId=other", TOKENS.acme);
    expect(outside.status).toBe(403);
    expect(outside.body.error?.code).toBe("control.tenant-forbidden");
    expect((await read("?allTenants=true", TOKENS.acme)).status).toBe(403);
    expect(fake.calls).toEqual([]);
  });

  it("GET /experiments strips salt and slotMap and excludes '*' for tenant-scoped callers (P1-1, P3-1)", async () => {
    const pages = [
      [
        recordOf({ experimentId: "exp-star", tenantScope: "*" }),
        recordOf({ experimentId: "exp-acme", tenantScope: "acme" }),
      ],
      [],
    ];
    let page = 0;
    fake.outcomes.set("list", () => Promise.resolve(pages[page++] ?? []));

    const scoped = await read("?tenantId=acme&limit=1", TOKENS.acme);
    expect(scoped.status).toBe(200);
    const items = scoped.body.data as readonly Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ experimentId: "exp-acme", tenantScope: "acme" });
    expect(items[0]).not.toHaveProperty("salt");
    expect(items[0]).not.toHaveProperty("slotMap");

    page = 0;
    const all = await read("?allTenants=true&limit=10", TOKENS.viewer);
    expect(
      (all.body.data as readonly Record<string, unknown>[]).map((r) => r.experimentId),
    ).toEqual(["exp-star", "exp-acme"]);
  });

  it("GET /experiments accepts every role in its tenant and passes filters through", async () => {
    fake.outcomes.set("list", [recordOf()]);
    for (const token of [TOKENS.viewer, TOKENS.operator, TOKENS.eraser, TOKENS.admin])
      expect((await read("?tenantId=acme", token)).status).toBe(200);

    await read("?tenantId=acme&workflow=support&status=active&status=promoted&limit=25");
    expect(fake.calls.at(-1)).toEqual({
      method: "list",
      args: [
        { workflow: "support", tenantId: "acme", statuses: ["active", "promoted"], limit: 25 },
      ],
    });
    await read("?allTenants=true");
    expect(fake.calls.at(-1)).toEqual({ method: "list", args: [{ limit: 100 }] });
    await read("");
    expect(fake.calls.at(-1)).toEqual({
      method: "list",
      args: [{ tenantId: "default", limit: 100 }],
    });
  });

  it.each([
    "?limit=0",
    "?limit=1001",
    "?limit=abc",
    "?status=unknown",
    "?tenantId=acme&allTenants=true",
    "?extra=1",
    "/exp-1?extra=1",
    "/exp-1/gate",
    "/exp-1/gate?variant=",
    "/exp-1/gate?variant=v1&extra=1",
  ])("GET %s is 400 control.query-invalid and asks nothing", async (path) => {
    const answer = await read(path);
    expect(answer.status).toBe(400);
    expect(answer.body.error?.code).toBe("control.query-invalid");
    expect(fake.calls).toEqual([]);
  });

  it("hides foreign and wildcard experiments behind the same 404 as missing ones (P2-1, P2-4)", async () => {
    fake.outcomes.set("experiments.find", recordOf({ tenantScope: "acme" }));
    fake.outcomes.set("status", statusOf({ tenantScope: "acme" }));
    expect((await read("/exp-1", TOKENS.acme)).status).toBe(200);
    expect((await read("/exp-1", TOKENS.viewer)).status).toBe(200);

    fake.outcomes.set("experiments.find", undefined);
    const missing = await read("/exp-missing", TOKENS.acme);
    for (const tenantScope of ["other", "*"]) {
      fake.calls.length = 0;
      fake.outcomes.set("experiments.find", recordOf({ tenantScope }));
      const deniedStatus = await read("/exp-1", TOKENS.acme);
      expect(deniedStatus.status).toBe(404);
      expect(deniedStatus.body).toEqual(missing.body);
      const deniedGate = await read("/exp-1/gate?variant=v1", TOKENS.acme);
      expect(deniedGate.status).toBe(404);
      expect(deniedGate.body).toEqual(missing.body);
      expect(fake.calls.some((call) => call.method === "status")).toBe(false);
    }
    fake.outcomes.set("experiments.find", recordOf({ tenantScope: "*" }));
    expect((await read("/exp-1", TOKENS.viewer)).status).toBe(200);
  });

  it("GET /experiments/:id/gate authorizes from find alone, reports recommendedExitCode, and 404s missing variant", async () => {
    fake.outcomes.set("experiments.find", recordOf({ tenantScope: "acme" }));
    const expected: readonly (readonly [string, number])[] = [
      ["promote", 0],
      ["rollback", 5],
      ["hold", 8],
    ];
    for (const [verdict, recommendedExitCode] of expected) {
      fake.calls.length = 0;
      fake.outcomes.set("gate", verdict);
      const answer = await read("/exp-1/gate?variant=v1", TOKENS.acme);
      expect(answer.status).toBe(200);
      expect(answer.body.data).toEqual({
        experimentId: "exp-1",
        variantId: "v1",
        verdict,
        recommendedExitCode,
      });
      expect(fake.calls.some((call) => call.method === "status")).toBe(false);
    }
    fake.outcomes.set("gate", new ExperimentNotFoundError({ message: "secret-variant-msg" }));
    const missingVariant = await read("/exp-1/gate?variant=nope", TOKENS.acme);
    expect(missingVariant.status).toBe(404);
    expect(missingVariant.body.error?.code).toBe("experiment.not-found");
    expect(JSON.stringify(missingVariant.body)).not.toContain("secret-variant-msg");
  });

  it("rejects wrong methods with 405", async () => {
    expect((await post(served, `${BASE}/exp-1`, TOKENS.admin)).status).toBe(405);
    expect((await post(served, `${BASE}/exp-1/gate`, TOKENS.admin)).status).toBe(405);
  });
});
