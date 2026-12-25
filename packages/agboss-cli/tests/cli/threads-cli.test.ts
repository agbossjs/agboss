/**
 * #1624 AC2: `agboss threads <cancel|stop|pause|unpause|history>` — cancel and stop need `--dry-run` or `--yes`,
 * pause and unpause run directly, `--actor` names the operator in the thread's status history instead of the owner,
 * and `--any-owner` (only with `--actor`) reaches a user-owned thread, which `--any-owner` alone is refused.
 */
import { describe, expect, it } from "vitest";
import { operator, pausedRun, projectFolder, removeFoldersAfterEach } from "./operator-fixtures.js";

removeFoldersAfterEach();

const rowsOf = (result: unknown): Record<string, unknown>[] => result as Record<string, unknown>[];

/** A thread of the user `user-42`, resting at its owner's pause. */
const userThread = (cwd: string) =>
  pausedRun(cwd, "owner", ["--owner", "user-42", "--thread", "t-42"]);

describe("AC2: cancel and stop are confirmed, pause and unpause are direct", () => {
  it("AC2: cancel and stop with neither --dry-run nor --yes are usage.confirmation-required (exit 2), nothing written", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const cancel = await operator(cwd, ["threads", "cancel", "t-42", "--owner", "user-42"]);
    const stop = await operator(cwd, ["threads", "stop", "t-42", "--owner", "user-42"]);
    const history = await operator(cwd, ["threads", "history", "t-42"]);

    for (const refused of [cancel, stop]) {
      expect(refused.code).toBe(2);
      expect(refused.body.error).toMatchObject({ code: "usage.confirmation-required" });
    }
    expect(rowsOf(history.body.result).map((row) => row.toStatus)).toEqual(["running", "paused"]);
  });

  it("AC2: --dry-run says what the call would reach and marks nothing", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const dry = await operator(cwd, ["threads", "stop", "t-42", "--owner", "user-42", "--dry-run"]);
    const none = await operator(cwd, ["threads", "cancel", "t-gone", "--dry-run"]);
    const history = await operator(cwd, ["threads", "history", "t-42"]);

    expect(dry.body.result).toEqual({
      dryRun: true,
      threadId: "t-42",
      tenantId: "default",
      wouldAffect: "paused",
    });
    expect(none.body.result).toMatchObject({ dryRun: true, wouldAffect: "none" });
    expect(rowsOf(history.body.result)).toHaveLength(2);
  });

  it("AC2: stop --yes halts the thread, pause and unpause need no --yes; the history names the owner who asked", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const pause = await operator(cwd, ["threads", "pause", "t-42", "--owner", "user-42"]);
    const paused = await operator(cwd, ["threads", "history", "t-42"]);
    const unpause = await operator(cwd, ["threads", "unpause", "t-42", "--owner", "user-42"]);
    const stop = await operator(cwd, [
      "threads",
      "stop",
      "t-42",
      "--owner",
      "user-42",
      "--reason",
      "enough",
      "--yes",
    ]);
    const again = await operator(cwd, ["threads", "stop", "t-42", "--owner", "user-42", "--yes"]);

    expect(pause.code, pause.call.stderr).toBe(0);
    expect(pause.body.result).toMatchObject({ state: "paused" });
    expect(rowsOf(paused.body.result).find((row) => row.trigger === "pause")).toMatchObject({
      actor: "user-42",
    });
    expect(unpause.code, unpause.call.stderr).toBe(0);
    expect(stop.code, stop.call.stderr).toBe(0);
    expect(stop.body.result).toEqual({ state: "stopped" });
    // a stopped thread is over: there is nothing left to stop
    expect(again.body.result).toEqual({ state: "not-running" });
  });

  it("AC2: cancel --yes cancels a paused thread; a second cancel finds nothing to cancel", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const cancel = await operator(cwd, [
      "threads",
      "cancel",
      "t-42",
      "--owner",
      "user-42",
      "--yes",
    ]);
    const again = await operator(cwd, ["threads", "cancel", "t-42", "--owner", "user-42", "--yes"]);

    expect(cancel.code, cancel.call.stderr).toBe(0);
    expect(cancel.body.result).toEqual({ cancelled: true, isUndoPending: false });
    expect(again.body.result).toEqual({ cancelled: false, isUndoPending: false });
  });

  it("AC2: unpausing a thread nobody paused is pause.not-paused (exit 4)", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const unpause = await operator(cwd, ["threads", "unpause", "t-42", "--owner", "user-42"]);

    expect(unpause.code).toBe(4);
    expect(unpause.body.error).toMatchObject({ code: "pause.not-paused" });
  });
});

describe("AC2: the actor and --any-owner", () => {
  it("AC2: --any-owner with --actor stops a user-owned thread, and pauses it first naming the actor, never the owner", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const pause = await operator(cwd, [
      "threads",
      "pause",
      "t-42",
      "--any-owner",
      "--actor",
      "sre-oncall",
      "--org",
      "ops",
      "--reason",
      "runaway",
    ]);
    const history = await operator(cwd, ["threads", "history", "t-42"]);
    const stop = await operator(cwd, [
      "threads",
      "stop",
      "t-42",
      "--any-owner",
      "--actor",
      "sre-oncall",
      "--org",
      "ops",
      "--yes",
    ]);

    expect(pause.code, pause.call.stderr).toBe(0);
    expect(rowsOf(history.body.result).find((one) => one.trigger === "pause")).toMatchObject({
      actor: "sre-oncall",
      reason: "runaway",
    });
    expect(JSON.stringify(history.body.result)).not.toContain("user-42");
    expect(stop.code, stop.call.stderr).toBe(0);
    expect(stop.body.result).toEqual({ state: "stopped" });
  });

  it("AC2: --any-owner without --actor is refused, and so is it with --owner; an actor alone is no key to another owner's thread", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    const bare = await operator(cwd, ["threads", "stop", "t-42", "--any-owner", "--yes"]);
    const owned = await operator(cwd, [
      "threads",
      "stop",
      "t-42",
      "--any-owner",
      "--actor",
      "sre-oncall",
      "--owner",
      "user-42",
      "--yes",
    ]);
    const actorOnly = await operator(cwd, [
      "threads",
      "stop",
      "t-42",
      "--actor",
      "sre-oncall",
      "--yes",
    ]);
    const orgOnly = await operator(cwd, ["threads", "pause", "t-42", "--org", "ops"]);
    const history = await operator(cwd, ["threads", "history", "t-42"]);

    expect(bare.code).toBe(2);
    expect(bare.body.error).toMatchObject({ code: "usage.option-value" });
    expect(owned.body.error).toMatchObject({ code: "usage.option-value" });
    expect(actorOnly.code).toBe(2);
    expect(actorOnly.body.error).toMatchObject({ code: "thread.permission-denied" });
    expect(orgOnly.body.error).toMatchObject({ code: "usage.option-value" });
    expect(rowsOf(history.body.result)).toHaveLength(2);
  });

  it("AC2: pause and unpause by an operator name the actor in the history", async () => {
    const cwd = projectFolder();
    await userThread(cwd);

    await operator(cwd, ["threads", "pause", "t-42", "--any-owner", "--actor", "sre-oncall"]);
    await operator(cwd, ["threads", "unpause", "t-42", "--any-owner", "--actor", "sre-oncall"]);
    const history = await operator(cwd, ["threads", "history", "t-42"]);

    const rows = rowsOf(history.body.result);
    expect(rows.find((row) => row.trigger === "pause")).toMatchObject({ actor: "sre-oncall" });
    expect(rows.find((row) => row.trigger === "unpause")).toMatchObject({ actor: "sre-oncall" });
  });

  it("AC2: a thread nobody has is thread.unknown (exit 2), a thread id that is no key's text is a usage error", async () => {
    const cwd = projectFolder();

    const unknown = await operator(cwd, ["threads", "stop", "t-gone", "--yes"]);
    const missing = await operator(cwd, ["threads", "history"]);

    expect(unknown.code).toBe(2);
    expect(unknown.body.error).toMatchObject({ code: "thread.unknown" });
    expect(missing.body.error).toMatchObject({ code: "usage.missing-argument" });
  });

  it("AC2: threads history of a thread with no history is an empty list", async () => {
    const cwd = projectFolder();

    const history = await operator(cwd, ["threads", "history", "t-none"]);

    expect(history.code).toBe(0);
    expect(history.body.result).toEqual([]);
  });
});
