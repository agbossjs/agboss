/**
 * #1665 + #1626: `/control/v1/experiments` mutating routes — RBAC (operator vs admin for build-split & wildcard),
 * uniform 404 across missing/foreign/wildcard ids, auth-before-body-shape, find-only auth, audit, and error mapping.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApplicationStoppingError } from "../../../src/core/errors.js";
import { duringChange } from "../../../src/core/made-change.js";
import {
  ExperimentConflictError,
  ExperimentInvalidError,
  ExperimentInvalidWeightsError,
  ExperimentStateError,
  ExperimentTooManyVariantsError,
  ExperimentUnmonitoredError,
} from "../../../src/experiments/errors.js";
import type { ExperimentRecord } from "../../../src/experiments/record.js";
import { ExperimentMode } from "../../../src/experiments/types.js";
import { fakeApp, post, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

const BASE = "/control/v1/experiments";
const validCreate = (more: Record<string, unknown> = {}) => ({
  name: "canary",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "base" },
  variants: [{ variantId: "v1", profile: "fast", weightBps: 500 }],
  ...more,
});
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
  slotMap: [],
  status: "active",
  version: 1,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  ...more,
});
const EXISTING = [
  ["/exp-1/reweight", { weights: { v1: 1000 } }],
  ["/exp-1/step", { variantId: "v1" }],
  ["/exp-1/promote", { variantId: "v1" }],
  ["/exp-1/abort", {}],
  ["/exp-1/abort", { variantId: "v1" }],
  ["/exp-1/close", {}],
] as const;

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

describe("#1665: mutating experiments over /control/v1/experiments", () => {
  it("enforces authentication (401) on create and all :id routes, and RBAC on create", async () => {
    const body = validCreate();
    expect((await post(served, BASE, undefined, body)).status).toBe(401);
    for (const [path, payload] of EXISTING)
      expect((await post(served, `${BASE}${path}`, undefined, payload)).status).toBe(401);
    expect((await post(served, BASE, TOKENS.viewer, body)).status).toBe(403);
    expect((await post(served, BASE, TOKENS.eraser, body)).status).toBe(403);
    expect(
      (await post(served, BASE, TOKENS.acme, validCreate({ tenantScope: "other" }))).status,
    ).toBe(403);
    expect((await post(served, BASE, TOKENS.acme, validCreate({ tenantScope: "*" }))).status).toBe(
      403,
    );
    expect(
      (await post(served, BASE, TOKENS.operator, validCreate({ tenantScope: "*" }))).status,
    ).toBe(403);
    expect(
      (await post(served, BASE, TOKENS.operator, validCreate({ mode: ExperimentMode.BuildSplit })))
        .status,
    ).toBe(403);
    expect(fake.calls).toEqual([]);
    fake.outcomes.set("create", { experiment: recordOf(), warnings: [] });
    expect((await post(served, BASE, TOKENS.acme, body)).status).toBe(200);
    expect(
      (
        await post(
          served,
          BASE,
          TOKENS.admin,
          validCreate({ mode: ExperimentMode.BuildSplit, tenantScope: "*" }),
        )
      ).status,
    ).toBe(200);
  });

  it("refuses build-split AND wildcard profile-split mutations by an operator via find alone (P2-3, P2-4)", async () => {
    for (const fixture of [
      recordOf({ mode: ExperimentMode.BuildSplit, tenantScope: "acme" }),
      recordOf({ mode: ExperimentMode.ProfileSplit, tenantScope: "*" }),
    ]) {
      fake.calls.length = 0;
      fake.outcomes.set("experiments.find", fixture);
      for (const [path, body] of EXISTING) {
        const answer = await post(served, `${BASE}${path}`, TOKENS.operator, body);
        expect(answer.status).toBe(403);
        expect(answer.body.error?.code).toBe("control.capability-forbidden");
      }
      expect(fake.calls.every((call) => call.method === "experiments.find")).toBe(true);
    }
  });

  it("hides foreign and wildcard experiments behind 404 before body-field checks (P2-1, P3-5)", async () => {
    for (const tenantScope of ["other", "*"]) {
      fake.calls.length = 0;
      fake.outcomes.set("experiments.find", recordOf({ tenantScope }));
      for (const [path, body] of EXISTING) {
        const answer = await post(served, `${BASE}${path}`, TOKENS.acme, body);
        expect(answer.status).toBe(404);
        expect(answer.body.error?.code).toBe("experiment.not-found");
      }
      // invalid route-specific field still yields 404 for unauthorized callers
      const badStep = await post(served, `${BASE}/exp-1/step`, TOKENS.acme, { fromBps: 15 });
      expect(badStep.status).toBe(404);
      expect(fake.calls.every((call) => call.method === "experiments.find")).toBe(true);
    }
  });

  it("refuses unknown fields, query params, bad content-type, oversized body, and invalid fromBps (P3-2)", async () => {
    const unknown = await post(served, BASE, TOKENS.operator, {
      ...validCreate(),
      actor: { id: "spoof" },
    });
    expect(unknown.status).toBe(400);
    expect((await post(served, `${BASE}?dryRun=true`, TOKENS.operator, validCreate())).status).toBe(
      400,
    );
    const plain = await fetch(`${served.origin}${BASE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.operator}`, "content-type": "text/plain" },
      body: JSON.stringify(validCreate()),
    });
    expect(plain.status).toBe(415);
    expect(
      (
        await post(
          served,
          BASE,
          TOKENS.operator,
          JSON.stringify(validCreate({ name: "a".repeat(300_000) })),
        )
      ).status,
    ).toBe(413);

    fake.outcomes.set("experiments.find", recordOf());
    for (const fromBps of [15, 10_010])
      expect(
        (await post(served, `${BASE}/exp-1/step`, TOKENS.operator, { variantId: "v1", fromBps }))
          .status,
      ).toBe(400);
  });

  it("fails closed with 503 when audit log is unavailable", async () => {
    fake.refuseLogs(true);
    const answer = await post(served, BASE, TOKENS.operator, validCreate());
    expect(answer.status).toBe(503);
    expect(answer.body.error?.code).toBe("control.audit-unavailable");
    expect(fake.calls).toEqual([]);
  });

  it("maps ExperimentError codes cleanly and flags post-write errors as mayHaveRun: true (P2-2)", async () => {
    const cases: readonly (readonly [Error, number, string])[] = [
      [new ExperimentInvalidError({ message: "secret-bad-input" }), 400, "experiment.invalid"],
      [
        new ExperimentInvalidWeightsError({ message: "secret-weight" }),
        400,
        "experiment.invalid-weights",
      ],
      [
        new ExperimentTooManyVariantsError({ message: "secret-count" }),
        400,
        "experiment.too-many-variants",
      ],
      [new ExperimentStateError({ message: "secret-state" }), 409, "experiment.state"],
      [new ExperimentConflictError({ message: "secret-conflict" }), 409, "experiment.conflict"],
      [
        new ExperimentUnmonitoredError({ message: "secret-unmonitored" }),
        409,
        "experiment.not-monitored",
      ],
    ];
    for (const [err, status, code] of cases) {
      fake.outcomes.set("create", err);
      const answer = await post(served, BASE, TOKENS.operator, validCreate());
      expect(answer.status).toBe(status);
      expect(answer.body.error?.code).toBe(code);
      expect(JSON.stringify(answer.body)).not.toContain("secret-");
      expect(Reflect.get(answer.body.error ?? {}, "mayHaveRun")).toBeUndefined();
    }
    fake.outcomes.set("experiments.find", recordOf());
    fake.outcomes.set("abort", duringChange(new ApplicationStoppingError({ message: "stopping" })));
    const late = await post(served, `${BASE}/exp-1/abort`, TOKENS.operator, {});
    expect(late.status).toBe(500);
    expect(Reflect.get(late.body.error ?? {}, "mayHaveRun")).toBe(true);
  });

  it("audits actorId, attempted/outcome, and reweight variantIds without invalid values (P2-3, P3-4)", async () => {
    fake.outcomes.set("experiments.find", recordOf());
    fake.outcomes.set("reweight", recordOf());
    await post(served, `${BASE}/exp-1/reweight`, TOKENS.operator, { weights: { v1: 1000 } });
    const text = JSON.stringify(fake.lines);
    expect(text).toContain('"phase":"attempted"');
    expect(text).toContain('"phase":"outcome"');
    expect(text).toContain('"actorId":"sre-olga"');
    expect(text).toContain('"[\\"v1\\"]"');

    fake.lines.length = 0;
    await post(served, BASE, TOKENS.operator, {
      ...validCreate({ workflow: "bad\nvalue-secret" }),
      extra: "leaked-value",
    });
    const refusedText = JSON.stringify(fake.lines);
    expect(refusedText).toContain("refused");
    expect(refusedText).not.toContain("bad\\nvalue-secret");
    expect(refusedText).not.toContain("leaked-value");
  });
});
