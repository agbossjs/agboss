/** #1615 AC4: `agboss schedules --remote`: one request per command, the token's identity, a refusal as the local call has it, and a change that is never sent twice. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyError, ScheduleError } from "@agboss/core";
import { ControlPlane, TOKENS } from "./control-plane.js";

const row = (tenantId: string, more: object = {}): object => ({
  ...{ name: "s1", workflow: "w", start: "w-start", tenantId, cadence: "every 300000 ms" },
  ...{ timeZone: "UTC", enabled: true, isPaused: false, hasBufferedRun: false },
  ...{ nextFireAt: new Date("2026-12-28T09:00:00.000Z"), isErased: false, isDormant: false },
  ...more,
});

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
  plane.outcomes.set("listSchedules", [row("default"), row("acme")]);
});
afterEach(async () => {
  await plane.stop();
});
const changes = () => plane.calls.filter(({ method }) => method !== "listSchedules");

describe("#1615 AC4: agboss schedules --remote", () => {
  it("list: one tenant's, or every one's, as a local call has them", async () => {
    const last = new Date("2026-12-28T08:55:00.000Z");
    plane.outcomes.set("listSchedules", [
      row("acme", { lastSlotAt: last, lastFiredAt: last, droppedSlotAt: last }),
      row("default"),
    ]);
    const { exit, body } = await plane.run(
      ["schedules", "list", "--tenant", "acme"],
      TOKENS.VIEWER,
    );
    expect([exit, body.command]).toEqual([0, "schedules"]);
    expect((body.result as { items: object[] }).items).toMatchObject([
      { tenantId: "acme", nextFireAt: "2026-12-28T09:00:00.000Z" },
    ]);
    const all = await plane.run(["schedules", "list", "--all-tenants"], TOKENS.VIEWER);
    expect((all.body.result as { items: object[] }).items).toHaveLength(2);
    expect(plane.asked).toEqual([
      "GET /control/v1/schedules?tenantId=acme",
      "GET /control/v1/schedules?allTenants=true",
    ]);
  });

  it("each change says to the application what its options say, as the token's operator", async () => {
    const actor = { id: "sre-olga" };
    plane.outcomes.set("triggerScheduleNow", { executionId: "e1", status: "queued" });
    for (const argv of [
      ["pause", "--reason", "stock take"],
      ["resume", "--catch-up"],
      ["trigger", "--idempotency-key", "january"],
    ]) {
      const [action = "", ...rest] = argv;
      const words = ["schedules", action, "s1", "--tenant", "acme", ...rest, "--yes"];
      const { exit } = await plane.run(words, TOKENS.OPERATOR);
      expect([action, exit]).toEqual([action, 0]);
    }
    expect(changes()).toEqual([
      {
        method: "pauseSchedule",
        args: ["s1", { reason: "stock take", actor, tenantId: "acme" }],
      },
      {
        method: "resumeSchedule",
        args: ["s1", { catchUp: true, actor, tenantId: "acme" }],
      },
      {
        method: "triggerScheduleNow",
        args: ["s1", { idempotencyKey: "january", actor, tenantId: "acme" }],
      },
    ]);
  });

  it("nothing is sent unconfirmed, a dry run changes nothing, a viewer may not and an operator is not another", async () => {
    const unconfirmed = await plane.run(["schedules", "trigger", "s1"]);
    expect([unconfirmed.exit, unconfirmed.body.error?.code]).toEqual([
      ...[2, "usage.confirmation-required"],
    ]);
    expect(plane.asked).toEqual([]);
    const dry = await plane.run(["schedules", "trigger", "s1", "--dry-run"]);
    expect(dry.body.result).toMatchObject({ dryRun: true, wouldChange: true });
    const viewer = await plane.run(["schedules", "trigger", "s1", "--yes"], TOKENS.VIEWER);
    expect([viewer.exit, viewer.body.error?.code]).toEqual([2, "control.capability-forbidden"]);
    const spoof = await plane.run(["schedules", "trigger", "s1", "--actor", "x", "--yes"]);
    expect([spoof.exit, spoof.body.error?.code]).toEqual([2, "control.actor-mismatch"]);
    expect(changes()).toEqual([]);
  });

  it.each([
    [2, "schedule.unknown", new ScheduleError.Unknown({ schedule: "s1" })],
    [4, "schedule.disabled", new ScheduleError.Disabled({ schedule: "s1" })],
    [4, "schedule.not-declared", new ScheduleError.NotDeclared({ schedule: "s1" })],
    [4, "schedule.tenant-erased", new ScheduleError.TenantErased({ schedule: "s1" })],
    [
      ...([4, "schedule.key-taken"] as const),
      new IdempotencyError.KeyConflict({ message: "taken", effect: "app.triggerScheduleNow" }),
    ],
    [
      ...([2, "schedule.key-unsupported"] as const),
      new IdempotencyError.SecretKeyMissing({ message: "none", effect: "app.triggerScheduleNow" }),
    ],
  ])("a refusal is exit %i, %s", async (exit, code, error) => {
    plane.outcomes.set("triggerScheduleNow", error);
    const refused = await plane.run(["schedules", "trigger", "s1", "--yes"]);
    expect([refused.exit, refused.body.error?.code]).toEqual([exit, code]);
  });

  it("a change whose answer was lost is exit 9, was sent once, and the next command lists the schedules", async () => {
    plane.answerWith = (req) => {
      req.socket.destroy();
    };
    const { exit, body } = await plane.run([
      "schedules",
      "trigger",
      "s1",
      "--tenant",
      "acme",
      "--yes",
    ]);
    expect([exit, body.error?.code]).toEqual([9, "remote.outcome-unknown"]);
    expect(body.error?.nextCommand).toBe(
      `agboss schedules list --remote ${plane.origin}/control/v1 --tenant acme`,
    );
    expect(plane.asked).toHaveLength(1);
  });

  it("text of the control plane does nothing on the terminal", async () => {
    const faking = "a\u001b[2Jb\nschedules: 0";
    plane.outcomes.set("listSchedules", [
      row("default", { name: faking, cadence: faking, isPaused: true, pauseReason: faking }),
    ]);
    const { stdout } = await plane.run(["schedules", "list"]);
    expect(stdout).not.toContain("\u001b");
  });
});
