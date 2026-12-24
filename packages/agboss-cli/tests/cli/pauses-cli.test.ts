/**
 * #1624 AC1: `agboss pauses <list|answer|reassign|timeout>` — a listing that hides the pauses' ids unless asked,
 * a reassignment by component name and a deadline change that need `--dry-run` or `--yes`, an answer that needs
 * neither and is `agboss run --pause`'s, on the stores `agboss run` wrote (`.agboss/cli.sqlite`).
 */
import { describe, expect, it } from "vitest";
import { agboss } from "./agboss.js";
import {
  HEADLESS_APP,
  operator,
  pausedRun,
  projectFolder,
  removeFoldersAfterEach,
  type Json,
} from "./operator-fixtures.js";

removeFoldersAfterEach();

const itemsOf = (body: Json & { result?: Json }): Json[] => (body.result?.items ?? []) as Json[];
const ANSWER = '{"approved":true,"limitUsd":100}';

describe("AC1: agboss pauses list", () => {
  it("AC1: lists the open pause by its key and leaves its id out unless --include-pause-ids", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const plain = await operator(cwd, ["pauses", "list"]);
    const withIds = await operator(cwd, ["pauses", "list", "--include-pause-ids"]);

    expect(plain.code).toBe(0);
    expect(itemsOf(plain.body)).toHaveLength(1);
    expect(itemsOf(plain.body)[0]).toMatchObject({
      pauseKey: paused.pauseKey,
      status: "pending",
      target: "delegate-limit-external-task",
      assignees: ["ops-queue"],
    });
    expect(itemsOf(plain.body)[0]).not.toHaveProperty("pauseId");
    expect(plain.call.stdout).not.toContain(paused.pauseId);
    expect(itemsOf(withIds.body)[0]).toMatchObject({ pauseId: paused.pauseId });
  });

  it("AC1: filters by target and assignee, pages with --limit and --cursor, and refuses a bad status or limit", async () => {
    const cwd = projectFolder();
    await pausedRun(cwd, "delegate");
    await pausedRun(cwd, "owner", ["--owner", "alice"]);

    const all = await operator(cwd, ["pauses", "list"]);
    const one = await operator(cwd, ["pauses", "list", "--target", "owner-limit-external-task"]);
    const nobody = await operator(cwd, ["pauses", "list", "--assignee", "nobody"]);
    const first = await operator(cwd, ["pauses", "list", "--limit", "1"]);
    const next = await operator(cwd, [
      "pauses",
      "list",
      "--limit",
      "1",
      "--cursor",
      String(first.body.result?.nextCursor),
    ]);
    const badStatus = await operator(cwd, ["pauses", "list", "--status", "weird"]);
    const badLimit = await operator(cwd, ["pauses", "list", "--limit", "0"]);

    expect(itemsOf(all.body)).toHaveLength(2);
    expect(itemsOf(one.body).map((pause) => pause.target)).toEqual(["owner-limit-external-task"]);
    expect(itemsOf(nobody.body)).toEqual([]);
    expect(itemsOf(first.body)).toHaveLength(1);
    expect(itemsOf(next.body)).toHaveLength(1);
    expect(itemsOf(next.body)[0]?.pauseKey).not.toBe(itemsOf(first.body)[0]?.pauseKey);
    expect(badStatus.code).toBe(2);
    expect(badLimit.body.error).toMatchObject({ code: "usage.option-value" });
  });

  it("AC1: another tenant's pauses are not listed, --all-tenants lists them, both flags together are refused", async () => {
    const cwd = projectFolder();
    await pausedRun(cwd, "delegate");

    const other = await operator(cwd, ["pauses", "list", "--tenant", "acme"]);
    const everyone = await operator(cwd, ["pauses", "list", "--all-tenants"]);
    const both = await operator(cwd, ["pauses", "list", "--all-tenants", "--tenant", "acme"]);

    expect(itemsOf(other.body)).toEqual([]);
    expect(itemsOf(everyone.body)).toHaveLength(1);
    expect(both.code).toBe(2);
  });
});

describe("AC1: agboss pauses reassign and timeout", () => {
  it("AC1: a change with neither --dry-run nor --yes is usage.confirmation-required, exit 2, nothing changed", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const reassign = await operator(cwd, [
      "pauses",
      "reassign",
      paused.pauseId,
      "--assignee",
      "deputy-1",
      "--answered-by",
      "ops-1",
    ]);
    const timeout = await operator(cwd, ["pauses", "timeout", paused.pauseId, "--timeout", "2h"]);
    const listed = await operator(cwd, ["pauses", "list"]);

    for (const refused of [reassign, timeout]) {
      expect(refused.code).toBe(2);
      expect(refused.body.error).toMatchObject({ code: "usage.confirmation-required" });
    }
    expect(itemsOf(listed.body)[0]?.assignees).toEqual(["ops-queue"]);
  });

  it("AC1: reassign --dry-run shows the open pause and what would change, and changes nothing", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const dry = await operator(cwd, [
      "pauses",
      "reassign",
      paused.pauseId,
      "--assignee",
      "deputy-1",
      "--reason",
      "leave",
      "--dry-run",
    ]);

    expect(dry.code, dry.call.stderr).toBe(0);
    expect(dry.body.result).toMatchObject({
      dryRun: true,
      pauseKey: paused.pauseKey,
      target: "delegate-limit-external-task",
      assignees: ["ops-queue"],
      wouldChange: { assignees: ["deputy-1"], reason: "leave" },
    });
    expect(itemsOf((await operator(cwd, ["pauses", "list"])).body)[0]?.assignees).toEqual([
      "ops-queue",
    ]);
  });

  it("AC1: reassign --yes moves the pause to deputy-1, naming its own target and channel as strings", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const moved = await operator(cwd, [
      "pauses",
      "reassign",
      paused.pauseId,
      "--assignee",
      "deputy-1",
      "--target",
      "delegate-limit-external-task",
      "--channel",
      "delegate-limit-channel",
      "--answered-by",
      "ops-queue",
      "--yes",
    ]);

    expect(moved.code, moved.call.stderr).toBe(0);
    expect(moved.body.result).toMatchObject({
      pauseKey: paused.pauseKey,
      target: "delegate-limit-external-task",
      channel: "delegate-limit-channel",
      assignees: ["deputy-1"],
    });
    expect(itemsOf((await operator(cwd, ["pauses", "list"])).body)[0]?.assignees).toEqual([
      "deputy-1",
    ]);
  });

  it("#1520: a stranger moves an assigned pause only with --any-assignee, which names the operator", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");
    const reassign = (...options: string[]) =>
      operator(cwd, ["pauses", "reassign", paused.pauseId, "--assignee", "deputy-1", ...options]);

    const refused = await reassign("--answered-by", "stranger", "--yes");
    const nobody = await reassign("--any-assignee", "--yes");
    const moved = await reassign("--answered-by", "stranger", "--any-assignee", "--yes");

    expect(refused.code).not.toBe(0);
    expect(refused.body.error).toMatchObject({ code: "run.pause-permission-denied" });
    expect(nobody.code).toBe(2);
    expect(String(nobody.body.error?.message)).toContain("--answered-by");
    expect(moved.code, moved.call.stderr).toBe(0);
    expect(moved.body.result).toMatchObject({ assignees: ["deputy-1"] });
  });

  it("#1520: --assignee-group names a group: shown by the dry run, refused for a channel that verifies none", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");
    const toGroup = (...options: string[]) =>
      operator(cwd, [
        ...["pauses", "reassign", paused.pauseId, "--assignee-group", "C-DESK", "--any-org"],
        ...options,
      ]);

    const dry = await toGroup("--dry-run");
    const moved = await toGroup("--answered-by", "ops-queue", "--yes");
    const both = await toGroup("--release", "--yes");

    expect(dry.body.result).toMatchObject({
      dryRun: true,
      wouldChange: { assignees: [{ group: "C-DESK" }], anyOrg: true },
    });
    expect(moved.body.error).toMatchObject({ code: "pause.target-incompatible" });
    expect(String(moved.body.error?.message)).toContain("does not verify");
    expect(both.body.error).toMatchObject({ code: "usage.option-value" });
  });

  it("AC1: an unknown target name is pause.target-incompatible (exit 2); reassigning with nothing to change is a usage error", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const unknown = await operator(cwd, [
      "pauses",
      "reassign",
      paused.pauseId,
      "--target",
      "no-such-task",
      "--answered-by",
      "ops-1",
      "--yes",
    ]);
    const nothing = await operator(cwd, ["pauses", "reassign", paused.pauseId, "--yes"]);
    const both = await operator(cwd, [
      "pauses",
      "reassign",
      paused.pauseId,
      "--assignee",
      "a",
      "--release",
      "--yes",
    ]);

    expect(unknown.code).toBe(2);
    expect(unknown.body.error).toMatchObject({ code: "pause.target-incompatible" });
    expect(String(unknown.body.error?.message)).toContain("no-such-task");
    expect(nothing.body.error).toMatchObject({ code: "usage.missing-option" });
    expect(both.body.error).toMatchObject({ code: "usage.option-value" });
  });

  it("AC1: timeout --dry-run shows the change; --yes sets the deadline from now; --clear takes it away", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");
    const before = itemsOf((await operator(cwd, ["pauses", "list"])).body)[0]?.expiresAt as string;

    const dry = await operator(cwd, [
      "pauses",
      "timeout",
      paused.pauseId,
      "--timeout",
      "2h",
      "--dry-run",
    ]);
    const set = await operator(cwd, [
      "pauses",
      "timeout",
      paused.pauseId,
      "--timeout",
      "2h",
      "--answered-by",
      "ops-queue",
      "--yes",
    ]);
    const cleared = await operator(cwd, [
      "pauses",
      "timeout",
      paused.pauseId,
      "--clear",
      "--answered-by",
      "ops-queue",
      "--yes",
    ]);

    expect(dry.body.result).toMatchObject({ dryRun: true, wouldChange: { timeout: 7_200_000 } });
    expect(set.code, set.call.stderr).toBe(0);
    const expiresAt = Date.parse(String(set.body.result?.expiresAt));
    expect(expiresAt).toBeGreaterThan(Date.now() + 7_100_000);
    expect(expiresAt).toBeLessThan(Date.now() + 7_300_000);
    expect(set.body.result?.previousExpiresAt).toBe(before);
    expect(cleared.code, cleared.call.stderr).toBe(0);
    expect(cleared.body.result).not.toHaveProperty("expiresAt");
    expect(itemsOf((await operator(cwd, ["pauses", "list"])).body)[0]).not.toHaveProperty(
      "expiresAt",
    );
  });

  it("AC1: a duration that is no wall or working form is usage.option-value; --timeout and --clear are one of them", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    for (const given of ["3x", "0s", "500ms", "-1h", "h"]) {
      const bad = await operator(cwd, [
        "pauses",
        "timeout",
        paused.pauseId,
        "--timeout",
        given,
        "--yes",
      ]);
      expect(bad.body.error, given).toMatchObject({ code: "usage.option-value" });
    }
    const neither = await operator(cwd, ["pauses", "timeout", paused.pauseId, "--yes"]);
    const both = await operator(cwd, [
      "pauses",
      "timeout",
      paused.pauseId,
      "--timeout",
      "1h",
      "--clear",
      "--yes",
    ]);
    expect(neither.body.error).toMatchObject({ code: "usage.missing-option" });
    expect(both.body.error).toMatchObject({ code: "usage.option-value" });
  });

  it("AC1: a closed or unknown pause is pause.closed (exit 4) on a dry run too", async () => {
    const cwd = projectFolder();

    const closed = await operator(cwd, [
      "pauses",
      "timeout",
      "no-such-pause",
      "--timeout",
      "1h",
      "--dry-run",
    ]);

    expect(closed.code).toBe(4);
    expect(closed.body.error).toMatchObject({ code: "pause.closed" });
  });
});

describe("AC1: agboss pauses answer", () => {
  it("AC1: answers without --yes and finishes the run; a second answer is run.pause-closed (exit 4)", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");

    const answered = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      ANSWER,
      "--answered-by",
      "ops-queue",
    ]);
    const again = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      ANSWER,
      "--answered-by",
      "ops-queue",
    ]);

    expect(answered.code, answered.call.stderr).toBe(0);
    expect(answered.body.result).toMatchObject({ status: "finished", thread: paused.thread });
    expect(again.code).toBe(4);
    expect(again.body.error).toMatchObject({ code: "run.pause-closed" });
    expect(itemsOf((await operator(cwd, ["pauses", "list"])).body)).toEqual([]);
  });

  it("AC1: needs exactly one of --decision and --reply, and not --answered-by with --owner", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "owner", ["--owner", "alice"]);

    const none = await operator(cwd, ["pauses", "answer", paused.pauseId, "--owner", "alice"]);
    const both = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      ANSWER,
      "--reply",
      "approve 100",
    ]);
    const callers = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      ANSWER,
      "--owner",
      "alice",
      "--answered-by",
      "ops-1",
    ]);
    const notJson = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      "{nope",
    ]);

    expect(none.body.error).toMatchObject({ code: "usage.missing-option" });
    expect(both.body.error).toMatchObject({ code: "usage.option-value" });
    expect(callers.body.error).toMatchObject({ code: "usage.option-value" });
    expect(notJson.body.error).toMatchObject({ code: "input.not-json" });
  });

  it("AC1: an owner's pause is answered by --owner, and a wrong owner is refused (exit 2)", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "owner", ["--owner", "alice"]);

    const wrong = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--decision",
      ANSWER,
      "--owner",
      "mallory",
    ]);
    const right = await operator(cwd, [
      "pauses",
      "answer",
      paused.pauseId,
      "--reply",
      "approve 100",
      "--owner",
      "alice",
    ]);

    expect(wrong.code).toBe(2);
    expect(wrong.body.error).toMatchObject({ code: "run.pause-permission-denied" });
    expect(right.code, right.call.stderr).toBe(0);
    expect(right.body.result).toMatchObject({ status: "finished" });
  });

  it("AC1: agboss run --pause answers a pause that pauses list shows, exactly as before", async () => {
    const cwd = projectFolder();
    const paused = await pausedRun(cwd, "delegate");
    const listed = await operator(cwd, ["pauses", "list", "--include-pause-ids"]);

    const viaRun = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        String(itemsOf(listed.body)[0]?.pauseId),
        "--decision",
        ANSWER,
        "--answered-by",
        "ops-queue",
        "--json",
      ],
      cwd,
    );

    expect(paused.pauseId).toBe(itemsOf(listed.body)[0]?.pauseId);
    expect(viaRun.code, viaRun.stderr).toBe(0);
    expect(itemsOf((await operator(cwd, ["pauses", "list"])).body)).toEqual([]);
  });
});
