/**
 * #1615 AC4: `/control/v1/schedules` — read by every role, changed by an operator, and only in the tenants the token reaches: the
 * application's calls reach every tenant's schedules. A refusal says that nothing was changed; what came after a run was queued never does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { duringChange } from "../../../src/core/made-change.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import type { ScheduleStatusRecord } from "../../../src/index.js";
import { IdempotencyError, ScheduleError } from "../../../src/index.js";
import { LogPipeline } from "../../../src/logging/log-pipeline.js";
import {
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "./listener-fixture.js";

const row = (name: string, more: Partial<ScheduleStatusRecord> = {}): ScheduleStatusRecord => ({
  ...{ name, workflow: "digest-workflow", start: "digest-start", tenantId: "default" },
  ...{ cadence: "every 300000 ms", timeZone: "UTC", enabled: true, isPaused: false },
  ...{ nextFireAt: new Date("2026-12-28T09:00:00.000Z"), hasBufferedRun: false },
  ...{ isErased: false, isDormant: false },
  ...more,
});
const RUN = {
  ...{ executionId: "e-7", threadId: "t-7", tenantId: "acme", workflow: "digest-workflow" },
  ...{ start: "digest-start", status: "queued", deduplicated: false },
  queuedAt: new Date("2026-12-28T08:59:00.000Z"),
};

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  fake.outcomes.set("listSchedules", [
    row("house-schedule"),
    row("acme-schedule", { tenantId: "acme" }),
    row("off-schedule", { tenantId: "acme", enabled: false }),
    row("gone-schedule", { tenantId: "acme", isErased: true }),
    row("still-schedule", { tenantId: "acme", isPaused: true }),
    row("beta-schedule", { tenantId: "beta" }),
  ]);
  fake.outcomes.set("pauseSchedule", undefined);
  fake.outcomes.set("resumeSchedule", undefined);
  fake.outcomes.set("triggerScheduleNow", RUN);
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const at = (path: string): string => `/control/v1/schedules${path}`;
const changes = () => fake.calls.filter(({ method }) => method !== "listSchedules");
const names = (data: unknown): readonly string[] =>
  (data as { items: readonly { name: string }[] }).items.map(({ name }) => name);
const audits = () =>
  fake.lines.filter(({ code }) => code === "control.audit").map(({ attributes }) => attributes);

describe("#1615 AC4: GET /control/v1/schedules", () => {
  it("answers the schedules of the tenant asked for, the default tenant's when none is named", async () => {
    expect(names((await get(served, at(""), TOKENS.viewer)).body.data)).toEqual(["house-schedule"]);
    const acme = await get(served, at("?tenantId=acme"), TOKENS.acme);
    expect(names(acme.body.data)).toEqual([
      ...["acme-schedule", "off-schedule", "gone-schedule", "still-schedule"],
    ]);
  });

  it("answers every tenant's to a caller of them all alone", async () => {
    expect(
      names((await get(served, at("?allTenants=true"), TOKENS.viewer)).body.data),
    ).toHaveLength(6);
    for (const query of ["?allTenants=true", "?tenantId=beta", ""]) {
      const answer = await get(served, at(query), TOKENS.acme);
      expect([query, answer.status, answer.body.error?.code]).toEqual([
        ...[query, 403, "control.tenant-forbidden"],
      ]);
    }
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses a parameter it does not take", async () => {
    expect((await get(served, at("?tenant=acme"), TOKENS.viewer)).status).toBe(400);
  });
});

describe("#1615 AC4: a change of a schedule", () => {
  it("is made as the principal, in the tenant named", async () => {
    const actor = { id: "acme-ann" };
    const tenantId = "acme";
    const paused = await post(served, at("/acme-schedule/pause"), TOKENS.acme, {
      tenantId,
      reason: "stock take",
    });
    const resumed = await post(served, at("/acme-schedule/resume"), TOKENS.acme, {
      tenantId,
      catchUp: true,
    });
    const ran = await post(served, at("/acme-schedule/trigger"), TOKENS.acme, {
      tenantId,
      idempotencyKey: "january",
    });

    expect(changes()).toEqual([
      {
        method: "pauseSchedule",
        args: ["acme-schedule", { reason: "stock take", actor, tenantId }],
      },
      {
        method: "resumeSchedule",
        args: ["acme-schedule", { catchUp: true, actor, tenantId }],
      },
      {
        method: "triggerScheduleNow",
        args: ["acme-schedule", { idempotencyKey: "january", actor, tenantId }],
      },
    ]);
    const done = { dryRun: false, name: "acme-schedule", tenantId };
    expect([paused.body.data, resumed.body.data]).toEqual([
      { ...done, action: "pause" },
      { ...done, action: "resume" },
    ]);
    expect(ran.body.data).toMatchObject({
      ...done,
      action: "trigger",
      execution: { executionId: "e-7" },
    });
  });

  it.each(["pause", "resume", "trigger"])(
    "%s: a schedule of another tenant is unknown, just as one that is not there",
    async (action) => {
      const asked = async (name: string, body: object, token: string) => {
        const { status, body: answer } = await post(served, at(`/${name}/${action}`), token, body);
        return [status, answer.error];
      };
      const nowhere = await asked("no-schedule", { tenantId: "acme" }, TOKENS.acme);
      expect(nowhere).toMatchObject([404, { code: "schedule.unknown" }]);
      expect(await asked("beta-schedule", { tenantId: "acme" }, TOKENS.acme)).toEqual(nowhere);
      // none is filled in, for a caller of every tenant either
      expect(await asked("acme-schedule", {}, TOKENS.operator)).toEqual(nowhere);
      expect(await asked("beta-schedule", { tenantId: "beta" }, TOKENS.acme)).toMatchObject([
        ...[403, { code: "control.tenant-forbidden" }],
      ]);
      expect(changes()).toEqual([]);
    },
  );

  it.each([
    ["pause", { catchUp: true }],
    ["pause", { actor: "someone" }],
    ["resume", { reason: "why" }],
    ["trigger", { reason: "why" }],
    ["trigger", { idempotencyKey: "" }],
    ["trigger", { idempotencyKey: "two  spaces" }],
    ["trigger", { idempotencyKey: 7 }],
    ["resume", { catchUp: "yes" }],
  ])("%s refuses %j and repeats none of it", async (action, body) => {
    const { status, body: answer } = await post(
      served,
      at(`/house-schedule/${action}`),
      TOKENS.operator,
      body,
    );
    expect([status, answer.error?.code]).toEqual([400, "control.body-invalid"]);
    expect(answer.error?.message).not.toContain("two  spaces");
    expect(changes()).toEqual([]);
  });

  it("a dry run asks nothing of the application and says whether the call would change anything", async () => {
    const wouldChange = async (name: string, action: string, more: object = {}) => {
      const body = { tenantId: "acme", dryRun: true, ...more };
      const { body: answer } = await post(served, at(`/${name}/${action}`), TOKENS.acme, body);
      expect(answer.data).toMatchObject({ dryRun: true, action, schedule: { name } });
      return (answer.data as { wouldChange: boolean }).wouldChange;
    };
    expect(await wouldChange("acme-schedule", "pause")).toBe(true);
    expect(await wouldChange("still-schedule", "pause")).toBe(false);
    expect(await wouldChange("still-schedule", "pause", { reason: "a new one" })).toBe(true);
    expect(await wouldChange("acme-schedule", "resume")).toBe(false);
    expect(await wouldChange("still-schedule", "resume")).toBe(true);
    expect(await wouldChange("still-schedule", "trigger")).toBe(true);
    expect(changes()).toEqual([]);
  });

  it("a dry run is refused where the call would be: an erased tenant's, a disabled one's trigger", async () => {
    const refused = async (name: string, action: string) => {
      const body = { tenantId: "acme", dryRun: true };
      const answer = await post(served, at(`/${name}/${action}`), TOKENS.acme, body);
      return [answer.status, answer.body.error?.code];
    };
    for (const action of ["pause", "resume", "trigger"])
      expect(await refused("gone-schedule", action)).toEqual([409, "schedule.tenant-erased"]);
    expect(await refused("off-schedule", "trigger")).toEqual([409, "schedule.disabled"]);
    expect((await refused("off-schedule", "pause"))[0]).toBe(200);
  });

  it.each([
    [404, new ScheduleError.Unknown({ schedule: "house-schedule" })],
    [409, new ScheduleError.TenantErased({ schedule: "house-schedule" })],
    [409, new ScheduleError.Disabled({ schedule: "house-schedule" })],
    [409, new ScheduleError.NotDeclared({ schedule: "house-schedule" })],
    [409, new IdempotencyError.KeyConflict({ message: "taken", effect: "app.triggerScheduleNow" })],
    [
      409,
      new IdempotencyError.SecretKeyMissing({ message: "none", effect: "app.triggerScheduleNow" }),
    ],
  ])(
    "a refusal of the application is %i and says that nothing was changed: %s",
    async (status, error) => {
      fake.outcomes.set("triggerScheduleNow", error);
      const answer = await post(served, at("/house-schedule/trigger"), TOKENS.operator);
      expect(answer.status).toBe(status);
      expect(answer.body.error).toMatchObject({ code: error.code });
      expect(answer.body.error).not.toHaveProperty("mayHaveRun");
      // wait for the outcome audit so a broken result() fails here instead of rejecting after the test
      await expect.poll(() => audits().length).toBe(2);
    },
  );

  it("an error out of a trigger whose run was accepted says that it may have run", async () => {
    const ended = duringChange(
      new ExecutionError.AlreadyTerminal({ message: "accepted, and over" }),
    );
    fake.outcomes.set("triggerScheduleNow", ended);
    const answer = await post(served, at("/house-schedule/trigger"), TOKENS.operator);
    expect([answer.status, answer.body.error]).toMatchObject([
      ...[500, { code: "execution.already-terminal", mayHaveRun: true }],
    ]);
    await expect.poll(() => audits().length).toBe(2);
  });

  it("is audited twice, with the schedule and the run it started, never with a key or a reason", async () => {
    await post(served, at("/acme-schedule/trigger"), TOKENS.acme, {
      tenantId: "acme",
      idempotencyKey: "january",
    });
    await post(served, at("/acme-schedule/pause"), TOKENS.acme, {
      tenantId: "acme",
      reason: "stock take",
    });
    await expect.poll(() => audits().length).toBe(4);

    expect(audits()).toMatchObject([
      { action: "schedules.trigger", phase: "attempted", schedule: "acme-schedule" },
      {
        action: "schedules.trigger",
        phase: "outcome",
        schedule: "acme-schedule",
        executionId: "e-7",
      },
      { action: "schedules.pause", phase: "attempted" },
      { action: "schedules.pause", phase: "outcome" },
    ]);
    expect(JSON.stringify(audits())).not.toMatch(/january|stock take/u);
  });

  it.each(["pause", "resume", "trigger"])(
    "%s does not run when it cannot be audited",
    async (action) => {
      const taken = vi.spyOn(fake.app.resolve(LogPipeline), "taken");
      fake.refuseLogs(true);
      const answer = await post(served, at(`/house-schedule/${action}`), TOKENS.operator);
      expect([answer.status, answer.body.error?.code]).toEqual([503, "control.audit-unavailable"]);
      expect(changes()).toEqual([]);
      await expect
        .poll(() => taken.mock.calls.map(([call]) => call.own?.phase))
        .toEqual(["attempted", "outcome"]);
    },
  );
});
