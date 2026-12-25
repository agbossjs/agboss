/**
 * #261 PR 3 — the context levels: `ApplicationContext` → `TenantContext` → `ExecutionContext`, each
 * linking up; the project's subclasses declared in `@Application({ tenantContext, executionContext })`
 * and injected; their values passed per execution, validated before the first step, frozen and
 * kept by a resume; the default tenant; threads keyed by tenant + thread.
 */
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../src/app/types.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { ExecutionContextUnavailableError, TenantContext } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import {
  BedAgent,
  BedRequestWorkflowStart,
  BedsDto,
  BookBedTool,
  ClinicApplication,
  ClinicTenantContext,
  clinicSeen,
  FreeBedsTool,
  resetClinicSeen,
  UnitDirectoryService,
} from "../flow/fixtures/clinic.fixture.js";
import { execute, answerOf } from "../helpers/flow.js";

const test = testWith(ClinicApplication);

const haifa = { tenantId: "haifa-clinic", units: [{ unitId: "icu", name: "Intensive care" }] };
const levi = { clinician: { clinicianId: "c-12" }, unitId: "icu" };
const approve = { approved: true };

beforeEach(resetClinicSeen);

describe("#261 AC4: the levels link up; the project's subclasses are declared and injected", () => {
  test("a tool reads its execution, its tenant and the application through one object", async ({
    app,
    mockModel,
  }) => {
    mockModel(BedAgent).thenReturn(
      callTool(FreeBedsTool, { ward: "icu" }),
      replyWith(BedsDto, { text: "2 beds" }),
    );

    const result = await app.execute(
      BedRequestWorkflowStart,
      { text: "a bed for room 4" },
      { tenant: haifa, execution: levi },
    );

    expect(result.tenantId).toBe("haifa-clinic");
    expect(clinicSeen.readings[0]).toEqual({
      tenantId: "haifa-clinic",
      weight: 1,
      unitName: "Intensive care",
      clinicianId: "c-12",
      applicationName: "clinic-application",
      sameTenant: true,
    });
  });

  test("the base tokens give the declared levels: one tenant object, frozen, linked to the one application", async ({
    app,
    mockModel,
  }) => {
    mockModel(BedAgent).thenReturn(replyWith(BedsDto, { text: "none" }));

    await app.execute(
      BedRequestWorkflowStart,
      { text: "a bed" },
      { tenant: { ...haifa, weight: 3 }, execution: levi },
    );

    const [tenant] = clinicSeen.tenants;
    expect(tenant).toBeInstanceOf(ClinicTenantContext);
    expect(tenant).toBeInstanceOf(TenantContext);
    expect(clinicSeen.readings[0]).toMatchObject({ weight: 3, sameTenant: true });
  });

  it("outside an execution a read throws, naming the consumer and the field — never undefined", async () => {
    const app = await createTestAppWith(ClinicApplication, {
      processEnv: {},
      gateway: createScriptedGateway(new ScriptBook()),
    });
    const directory = app.resolve(UnitDirectoryService);

    expect(() => directory.unitName("icu")).toThrow(ExecutionContextUnavailableError);
    expect(() => directory.unitName("icu")).toThrow(
      "UnitDirectoryService read tenantContext.units outside an execution",
    );
    await app.close();
  });
});

describe("#261 AC4: the values are validated before the first step and frozen", () => {
  test("an invalid value is dto.invalid and onRunRejected: the field named, never the value", async ({
    app,
    mockModel,
  }) => {
    // no script: a model call would fail the test as a blocked live call
    const tenant = { tenantId: "haifa-clinic", units: [{ unitId: 4711, name: "ICU" }] };

    const refused = execute(
      app,
      BedRequestWorkflowStart,
      { text: "a bed" },
      {
        tenant,
        execution: levi,
      },
    );

    await expect(refused).rejects.toMatchObject({ code: "validation.dto-invalid" });
    await expect(refused).rejects.toThrow(/units\[0\]\.unitId/);
    await expect(refused).rejects.not.toThrow(/4711/);
    expect(clinicSeen.rejections).toMatchObject([
      { operation: "execute", code: "validation.dto-invalid" },
    ]);
    expect(clinicSeen.rejections[0]?.message).not.toContain("4711");
    expect(mockModel(BedAgent).requests).toHaveLength(0);
  });

  test("a missing execution field, a weight that is not a positive integer: rejected", async ({
    app,
  }) => {
    const noUnit = { clinician: { clinicianId: "c-12" } };

    await expect(
      execute(app, BedRequestWorkflowStart, { text: "a" }, { tenant: haifa, execution: noUnit }),
    ).rejects.toThrow(/invalid ClinicExecutionContext: unitId/);
    await expect(
      execute(
        app,
        BedRequestWorkflowStart,
        { text: "a" },
        {
          tenant: { ...haifa, weight: 0 },
          execution: levi,
        },
      ),
    ).rejects.toThrow(/invalid ClinicTenantContext: weight/);
  });

  test("frozen: the tenant and everything in it; the caller's own object is not touched", async ({
    app,
    mockModel,
  }) => {
    mockModel(BedAgent).thenReturn(replyWith(BedsDto, { text: "none" }));
    const tenant = { tenantId: "haifa-clinic", units: [{ unitId: "icu", name: "ICU" }] };

    await app.execute(BedRequestWorkflowStart, { text: "a bed" }, { tenant, execution: levi });

    const [seenTenant] = clinicSeen.tenants;
    expect(Object.isFrozen(seenTenant)).toBe(true);
    expect(Object.isFrozen((seenTenant as ClinicTenantContext).units[0])).toBe(true);
    expect(Object.isFrozen(tenant.units[0])).toBe(false);
  });

  test.for([0, -1, 1001, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "#1616: a tenant's weight of %s is refused: a whole number from 1 to 1000",
    async (weight, { app }) => {
      await expect(
        app.execute(
          BedRequestWorkflowStart,
          { text: "a bed" },
          { tenant: { ...haifa, weight }, execution: levi },
        ),
      ).rejects.toThrow(/invalid ClinicTenantContext: weight/);
      expect(clinicSeen.readings).toHaveLength(0);
    },
  );

  test("#1616: the greatest weight, 1000, is taken as it is", async ({ app, mockModel }) => {
    mockModel(BedAgent).thenReturn(replyWith(BedsDto, { text: "none" }));
    await app.execute(
      BedRequestWorkflowStart,
      { text: "a bed" },
      { tenant: { ...haifa, weight: 1000 }, execution: levi },
    );
    expect(clinicSeen.readings[0]).toMatchObject({ weight: 1000 });
  });

  test("a resume runs on the values the execution started with; it takes only the tenant's id", async ({
    app,
    mockModel,
  }) => {
    mockModel(BedAgent).thenReturn(
      callTool(BookBedTool, { ward: "icu" }),
      replyWith(BedsDto, { text: "booked" }),
    );
    const paused = await app.execute(
      BedRequestWorkflowStart,
      { text: "book a bed" },
      { tenant: haifa, execution: levi },
    );

    const done = await app.resume(answerOf(paused, approve), { tenantId: "haifa-clinic" });

    expect(done.output).toEqual({ text: "booked" });
    expect(clinicSeen.readings[0]).toMatchObject({ tenantId: "haifa-clinic", clinicianId: "c-12" });
  });
});

describe("#261 AC5: the default tenant; a thread's key is tenant + thread", () => {
  test("no tenantId passed on an application with a tenantContext → refused, never 'default' (#1324e)", async ({
    app,
  }) => {
    const refused = app.execute(
      BedRequestWorkflowStart,
      { text: "a bed" },
      { tenant: { units: [] }, execution: levi },
    );

    await expect(refused).rejects.toBeInstanceOf(ValidationError.TenantRequired);
    expect(clinicSeen.readings).toHaveLength(0);
  });

  test("another tenant's thread does not exist for the caller: its id is a thread of its own", async ({
    app,
    mockModel,
  }) => {
    mockModel(BedAgent).thenReturn(
      replyWith(BedsDto, { text: "none" }),
      replyWith(BedsDto, { text: "none either" }),
    );
    const first = await app.execute(
      BedRequestWorkflowStart,
      { text: "a bed" },
      { tenant: haifa, execution: levi },
    );
    const telAviv = { tenantId: "tel-aviv-clinic", units: [] };

    const continued = app.execute(
      BedRequestWorkflowStart,
      { text: "again" },
      { threadId: first.threadId, tenant: telAviv, execution: levi },
    );

    // the same id in tel-aviv is a new thread of tel-aviv's (#262 Q4): haifa's turns are not in it
    expect((await continued).threadId).toBe(first.threadId);
    const [inHaifa, inTelAviv] = mockModel(BedAgent).requests;
    expect(inTelAviv?.kind === "chat" && inTelAviv.messages.length).toBe(
      inHaifa?.kind === "chat" && inHaifa.messages.length,
    );
    expect(await app.cancel(first.threadId, { tenantId: "tel-aviv-clinic" })).toEqual({
      cancelled: false,
      isUndoPending: false,
    });
    await expect(app.cancel(first.threadId, { tenantId: "eilat-clinic" })).rejects.toBeInstanceOf(
      ExecutionError.UnknownThread,
    );
    expect(await app.cancel(first.threadId, { tenantId: "haifa-clinic" })).toEqual({
      cancelled: false,
      isUndoPending: false,
    });
  });

  test("another tenant cannot resume a pause; its own tenant does", async ({ app, mockModel }) => {
    mockModel(BedAgent).thenReturn(
      callTool(BookBedTool, { ward: "icu" }),
      replyWith(BedsDto, { text: "booked" }),
    );
    const paused = await app.execute(
      BedRequestWorkflowStart,
      { text: "book" },
      { tenant: haifa, execution: levi },
    );

    await expect(app.resume(answerOf(paused, approve))).rejects.toBeInstanceOf(
      ValidationError.TenantRequired,
    );
    await expect(
      app.resume(answerOf(paused, approve), { tenantId: "tel-aviv-clinic" }),
    ).rejects.toBeInstanceOf(PauseError.UnknownPause);
    const done = await app.resume(answerOf(paused, approve), { tenantId: "haifa-clinic" });
    expect(done.tenantId).toBe("haifa-clinic");
  });
});

/** Compile-time checks (tsc): the options are typed by the start's application. */
export function typedOptions(app: App): void {
  // @ts-expect-error — the clinic declares its contexts: their values are required
  void app.execute(BedRequestWorkflowStart, { text: "a" });
  // @ts-expect-error — `execution` must be ClinicExecutionContext's values
  void app.execute(BedRequestWorkflowStart, { text: "a" }, { tenant: haifa, execution: {} });
  void app.execute(BedRequestWorkflowStart, { text: "a" }, { tenant: haifa, execution: levi });
}
