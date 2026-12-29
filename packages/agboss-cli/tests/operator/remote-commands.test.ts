/**
 * #1626 (AC4, AC5): `agboss holds`, `steer`, `erase` and `snapshots` against `--remote`, from an empty directory with no database
 * credentials: the same envelope and exit codes as a local call, the actor the token's, nothing sent that was not confirmed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionError } from "@agboss/core";
import { ControlPlane, TOKENS } from "./control-plane.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
});
afterEach(async () => {
  await plane.stop();
});

const refusal = (code: string): Error =>
  Object.assign(new ExecutionError.Held({ rootExecutionId: "e1" } as never), { code });

const HELD = {
  executionId: "e1",
  tenantId: "acme",
  threadId: "t1",
  reason: "no-compatible-build",
  heldByBuildId: "b1",
  heldAt: new Date("2026-01-01T00:00:00.000Z"),
  holdEpoch: 1,
};
const CHANGED = { dryRun: false, matched: 1, changed: 1, hasMore: false, items: [] };

describe("#1626 AC5: agboss holds --remote", () => {
  it("list: the selection goes as asked, the page comes back grouped, and the command it recommends goes to the same remote", async () => {
    plane.outcomes.set("listHeld", { items: [HELD], nextCursor: "c2" });
    const { exit, body, stderr } = await plane.run(
      ["holds", "list", "--tenant", "acme", "--reason", "no-compatible-build", "--limit", "5"],
      TOKENS.VIEWER,
    );
    expect(exit, stderr).toBe(0);
    expect(plane.calls).toEqual([
      {
        method: "listHeld",
        args: [{ tenantId: "acme", reason: "no-compatible-build", limit: 5 }],
      },
    ]);
    expect(body.result).toMatchObject({
      items: [{ executionId: "e1", heldAt: "2026-01-01T00:00:00.000Z" }],
      truncated: true,
      nextCursor: "c2",
      groups: [
        {
          count: 1,
          recommendedCommand: `agboss holds lift --reason no-compatible-build --build b1 --tenant acme --remote ${plane.origin} --dry-run`,
        },
      ],
    });
  });

  it.each([
    ["lift", "liftHold"],
    ["cancel", "cancelHeld"],
  ])("%s: the selectors, the note and the token's actor", async (verb, method) => {
    plane.outcomes.set(method, CHANGED);
    const { exit, body, stderr } = await plane.run(
      [
        "holds",
        verb,
        "--tenant",
        "acme",
        "--thread",
        "t1",
        "--build",
        "b1",
        "--note",
        "n",
        "--yes",
      ],
      TOKENS.OPERATOR,
    );
    expect(exit, stderr).toBe(0);
    expect(plane.calls[0]?.args).toEqual([
      {
        tenantId: "acme",
        threadId: "t1",
        heldByBuildId: "b1",
        limit: 100,
        dryRun: false,
        operatorReason: "n",
        actor: { id: "sre-olga" },
      },
    ]);
    expect(body).toMatchObject({ ok: true, command: "holds", result: CHANGED });
  });

  it("no selector is every held execution of the scope, said so to the server", async () => {
    plane.outcomes.set("liftHold", { ...CHANGED, dryRun: true });
    const { exit, stderr } = await plane.run(["holds", "lift", "--all-tenants", "--dry-run"]);
    expect(exit, stderr).toBe(0);
    expect(plane.calls[0]?.args).toEqual([
      { allTenants: true, limit: 100, dryRun: true, actor: { id: "sre-alice" } },
    ]);
  });

  it("a change that failed on some is a conflict, as it is locally", async () => {
    plane.outcomes.set("cancelHeld", {
      ...CHANGED,
      changed: 0,
      items: [{ executionId: "e1", tenantId: "acme", outcome: "failed", code: "x.y" }],
    });
    const { exit, body } = await plane.run(["holds", "cancel", "--execution", "e1", "--yes"]);
    expect([exit, body.error?.code]).toEqual([4, "holds.change-failed"]);
  });

  it("asks nothing of the server for a change nobody confirmed, a role that may not or an actor that is not the token's", async () => {
    const unconfirmed = await plane.run(["holds", "lift", "--thread", "t1"]);
    expect([unconfirmed.exit, unconfirmed.body.error?.code]).toEqual([
      2,
      "usage.confirmation-required",
    ]);
    expect(unconfirmed.body.error?.nextCommand).toBe(
      `agboss holds lift --thread t1 --remote ${plane.origin} --dry-run`,
    );
    expect(plane.asked).toEqual([]);
    const viewer = await plane.run(["holds", "lift", "--thread", "t1", "--yes"], TOKENS.VIEWER);
    expect([viewer.exit, viewer.body.error?.code]).toEqual([2, "control.capability-forbidden"]);
    const spoof = await plane.run(["holds", "lift", "--thread", "t1", "--actor", "x", "--yes"]);
    expect([spoof.exit, spoof.body.error?.code]).toEqual([2, "control.actor-mismatch"]);
    expect(plane.calls).toEqual([]);
  });
});

describe("#1626 AC4: agboss steer --remote", () => {
  const STEERED = { executionId: "e1", steerId: "s1", unpaused: true };

  it("needs no --actor: the token's is the one recorded", async () => {
    plane.outcomes.set("steer", STEERED);
    const { exit, body, stderr } = await plane.run([
      "steer",
      "t/1",
      "Be concise",
      "--tenant",
      "acme",
      "--agent",
      "research-agent",
      "--owner",
      "u1",
      "--unpause",
    ]);
    expect(exit, stderr).toBe(0);
    expect(plane.calls).toEqual([
      {
        method: "steer",
        args: [
          "t/1",
          {
            tenantId: "acme",
            actor: { id: "sre-alice" },
            instruction: "Be concise",
            ownerId: "u1",
            agent: "research-agent",
            unpause: true,
          },
        ],
      },
    ]);
    expect(body.result).toEqual(STEERED);
  });

  it("an --actor that is not the token's is refused and nothing is written; --org needs --actor", async () => {
    const spoof = await plane.run(["steer", "t1", "Spoof", "--actor", "someone-else"]);
    expect([spoof.exit, spoof.body.error?.code]).toEqual([2, "control.actor-mismatch"]);
    const org = await plane.run(["steer", "t1", "x", "--org", "o1"]);
    expect([org.exit, org.body.error?.code]).toEqual([2, "usage.option-value"]);
    expect(plane.calls).toEqual([]);
  });

  it.each([
    "execution.already-terminal",
    "execution.held",
    "execution.erased",
    "execution.thread-owner-mismatch",
    "execution.unknown-thread",
    "execution.erasure-in-progress",
  ])("a thread that takes no directive (%s) is steer.refused, exit 4, as locally", async (code) => {
    plane.outcomes.set("steer", refusal(code));
    const { exit, body } = await plane.run(["steer", "t1", "x"]);
    expect([exit, body.error?.code]).toEqual([4, "steer.refused"]);
    expect(body.error).toMatchObject({ details: { cause: code } });
  });
});

describe("#1626 AC5: agboss erase --remote", () => {
  const REPORT = {
    jobId: "job-1",
    status: "completed",
    selector: { tenantId: "acme", ownerId: "u-42" },
    trees: { total: 1, cancelled: 0, notSelected: 0 },
    stores: {},
    kept: [],
    unfinishedUndo: [],
    forks: [],
    notices: [],
  };

  it.each([
    [["owner", "--owner", "u-42"], { tenantId: "acme", ownerId: "u-42" }],
    [["thread", "--thread", "t1"], { tenantId: "acme", threadId: "t1" }],
    [["actor", "--actor", "emp-7"], { tenantId: "acme", actorId: "emp-7" }],
    [["tenant"], { tenantId: "acme" }],
  ])("%j: the selection, whole only when it is the tenant", async (words, selection) => {
    plane.outcomes.set("eraseData", REPORT);
    const { exit, body, stderr } = await plane.run(
      ["erase", ...words, "--tenant", "acme", "--yes"],
      TOKENS.ERASER,
    );
    expect(exit, stderr).toBe(0);
    expect(plane.calls[0]?.args[0]).toEqual(selection);
    expect(body.result).toEqual(REPORT);
  });

  it("passes the options, and an actor's id is in nothing it prints", async () => {
    plane.outcomes.set("eraseData", refusal("erasure.blocked-by-open-pauses"));
    const { exit, body, stdout, stderr } = await plane.run([
      "erase",
      "actor",
      "--tenant",
      "acme",
      "--actor",
      "emp-7",
      "--anonymise-org-id",
      "--reassign-open-pauses-to",
      "bo",
      "--dry-run",
    ]);
    expect(plane.calls[0]?.args[1]).toMatchObject({
      dryRun: true,
      abandonUndo: false,
      anonymiseOrgId: true,
      reassignOpenPausesTo: "bo",
    });
    expect([exit, body.error?.code]).toEqual([4, "erase.blocked-by-open-pauses"]);
    expect(stdout + stderr).not.toContain("emp-7");
  });

  it.each([
    [
      "names the pauses to who may answer them",
      TOKENS.ADMIN,
      { pauseIds: ["p-1"] },
      "app.reassignPause",
    ],
    [
      "says to an eraser how they are found",
      TOKENS.ERASER,
      undefined,
      "agboss pauses list --assignee",
    ],
  ])("an actor whose open pauses are in the way: %s", async (_what, token, details, hint) => {
    plane.outcomes.set(
      "eraseData",
      Object.assign(refusal("erasure.blocked-by-open-pauses"), { pauseIds: ["p-1"] }),
    );
    const { body } = await plane.run(["erase", "actor", "--actor", "emp-7", "--yes"], token);

    expect(body.error?.code).toBe("erase.blocked-by-open-pauses");
    expect(body.error?.details).toEqual(details);
    expect(body.error?.hint).toContain(hint);
  });

  it("an application with no key to anonymise with is exit 3, as locally", async () => {
    plane.outcomes.set("eraseData", refusal("erasure.no-anonymisation-key"));
    const { exit, body } = await plane.run(["erase", "actor", "--actor", "emp-7", "--yes"]);
    expect([exit, body.error?.code]).toEqual([3, "erase.no-anonymisation-key"]);
  });

  it("an --abandon-undo another instance's run could not take is exit 4 under the code of a local call, and names no request it was not told", async () => {
    plane.outcomes.set("eraseData", refusal("erasure.abandon-not-kept"));
    const { exit, body, stdout, stderr } = await plane.run(
      ["erase", "owner", "--owner", "o1", "--tenant", "acme", "--abandon-undo", "--yes"],
      TOKENS.ERASER,
    );
    expect([exit, body.error?.code]).toEqual([4, "erase.running"]);
    expect(body.error?.message).toContain("the option was not kept");
    expect(stdout + stderr).not.toContain("undefined");
  });

  const answeredTrees = (named: object) => {
    plane.answerWith = (_req, res) => {
      const error = { code: "erasure.trees-failed", message: "x", mayHaveRun: true, ...named };
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error }));
    };
    return plane.run(["erase", "owner", "--owner", "o1", "--tenant", "acme", "--yes"]);
  };

  it("an erasure that stopped at some executions is exit 4, as locally, and names its request in quoted commands to the same remote", async () => {
    const { exit, body } = await answeredTrees({
      jobId: "job 1;x",
      executionIds: ["e1", "e2"],
      total: 120,
    });
    expect([exit, body.error?.code]).toEqual([4, "erase.trees-failed"]);
    expect(body.error?.details).toEqual({
      jobId: "job 1;x",
      executionIds: ["e1", "e2"],
      total: 120,
    });
    expect(body.error?.nextCommand).toBe(`agboss erase status 'job 1;x' --remote ${plane.origin}`);
    expect(body.error?.hint).toContain(`agboss erase cancel 'job 1;x' --remote ${plane.origin}`);
    expect(body.error?.hint).not.toContain("undefined");
  });

  it.each([
    ["no request", {}],
    ["a request that is no text", { jobId: 7, executionIds: ["e1"], total: 1 }],
  ])("an answer that names %s leaves the outcome unknown", async (_what, named) => {
    const { exit, body } = await answeredTrees(named);
    expect([exit, body.error?.code]).toEqual([9, "remote.outcome-unknown"]);
  });

  const streamedFailure = (last: object) => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const entry = { kind: "provenance", entryKind: "execution", tenantId: "acme", id: "e1" };
      res.end(`${JSON.stringify(entry)}\n${JSON.stringify({ kind: "error", ...last })}\n`);
    };
    const words = ["erase", "owner", "--owner", "o1", "--tenant", "acme", "--yes"];
    return plane.run([...words, "--provenance-manifest-out", "failed.jsonl"]);
  };

  it.each([
    [
      "stopped at some executions",
      { code: "erasure.trees-failed", mayHaveRun: true, executionIds: ["e1"], total: 1 },
      "erase.trees-failed",
    ],
    ["could not take --abandon-undo", { code: "erasure.abandon-not-kept" }, "erase.running"],
  ])("an erasure that %s after its manifest began names its request", async (_what, last, code) => {
    const { exit, body } = await streamedFailure({ ...last, jobId: "job-1" });
    expect([exit, body.error?.code]).toEqual([4, code]);
    expect(body.error?.nextCommand).toBe(`agboss erase status job-1 --remote ${plane.origin}`);
  });

  it.each([
    ["no request", { code: "erasure.trees-failed", mayHaveRun: true }],
    ["a code that is not an erasure's", { code: "sql.down", jobId: "job-1" }],
    ["no code", { jobId: "job-1" }],
    [
      "a refusal that may have run",
      { code: "erasure.abandon-not-kept", mayHaveRun: true, jobId: "job-1" },
    ],
  ])("a stream that ends with %s leaves the outcome unknown", async (_what, last) => {
    const { exit, body } = await streamedFailure(last);
    expect([exit, body.error?.code]).toEqual([9, "remote.outcome-unknown"]);
  });

  it("--provenance-manifest-out: each tree and thread is a line of the local file, as a local call writes it", async () => {
    plane.outcomes.set(
      "eraseData",
      async (_selection: unknown, options: { provenanceManifest: (entry: object) => unknown }) => {
        await options.provenanceManifest({ kind: "execution", tenantId: "acme", id: "e1" });
        await options.provenanceManifest({ kind: "thread", tenantId: "acme", id: "t1" });
        return REPORT;
      },
    );
    const { exit, body, stderr } = await plane.run([
      "erase",
      "tenant",
      "--tenant",
      "acme",
      "--provenance-manifest-out",
      "manifest.jsonl",
      "--confirm",
      "tenant:acme",
    ]);
    expect(exit, stderr).toBe(0);
    expect(body.result).toEqual(REPORT);
    expect(readFileSync(join(plane.cwd, "manifest.jsonl"), "utf8")).toBe(
      '{"kind":"execution","tenantId":"acme","id":"e1"}\n{"kind":"thread","tenantId":"acme","id":"t1"}\n',
    );
  });

  it("status and cancel by job id; an unknown job is exit 3 and one past phase 1 exit 4", async () => {
    plane.outcomes.set("erasureStatus", REPORT);
    plane.outcomes.set("cancelErasure", { ...REPORT, status: "cancelled" });
    const status = await plane.run(["erase", "status", "job-1"]);
    expect(status.exit, status.stderr).toBe(0);
    expect(status.body.result).toEqual(REPORT);
    const cancelled = await plane.run(["erase", "cancel", "job-1", "--yes"]);
    expect(cancelled.body.result).toMatchObject({ status: "cancelled" });
    plane.outcomes.set("cancelErasure", refusal("erasure.cannot-cancel"));
    const late = await plane.run(["erase", "cancel", "job-1", "--yes"]);
    expect([late.exit, late.body.error?.code]).toEqual([4, "erase.cannot-cancel"]);
    plane.outcomes.set("erasureStatus", undefined);
    const unknown = await plane.run(["erase", "status", "nope"]);
    expect([unknown.exit, unknown.body.error?.code]).toEqual([3, "erase.unknown-job"]);
  });

  it("an operator may not erase, and an unconfirmed erasure is not sent", async () => {
    const operator = await plane.run(
      ["erase", "tenant", "--tenant", "acme", "--yes"],
      TOKENS.OPERATOR,
    );
    expect([operator.exit, operator.body.error?.code]).toEqual([2, "control.capability-forbidden"]);
    const asked = plane.asked.length;
    const unconfirmed = await plane.run(["erase", "owner", "--owner", "u-42"]);
    expect(unconfirmed.body.error?.code).toBe("usage.confirmation-required");
    expect(unconfirmed.body.error?.nextCommand).toBe(
      `agboss erase owner --tenant default --owner u-42 --remote ${plane.origin} --dry-run`,
    );
    expect(plane.asked).toHaveLength(asked);
    expect(plane.calls).toEqual([]);
  });
});

describe("#1626 AC5: agboss snapshots --remote", () => {
  it("export and activate, as a local call answers them", async () => {
    const live = { application: "shop", snapshots: [] };
    plane.outcomes.set("exportLiveSnapshots", live);
    const exported = await plane.run(["snapshots", "export"]);
    expect(exported.exit, exported.stderr).toBe(0);
    expect(exported.body.result).toEqual(live);
    const activation = {
      buildId: "b1",
      isRegistered: true,
      previousSequence: 1,
      buildSequence: 3,
      dryRun: true,
    };
    plane.outcomes.set("activateBuild", activation);
    const activated = await plane.run(["snapshots", "activate", "--build", "b1", "--dry-run"]);
    expect(activated.body.result).toEqual(activation);
    expect(plane.calls.at(-1)?.args).toEqual([{ buildId: "b1", dryRun: true }]);
    plane.outcomes.set("activateBuild", { ...activation, isRegistered: false });
    const unknown = await plane.run(["snapshots", "activate", "--build", "b9", "--yes"]);
    expect([unknown.exit, unknown.body.error?.code]).toEqual([3, "snapshots.unknown-build"]);
  });

  it("an operator may not activate a build", async () => {
    const { exit, body } = await plane.run(
      ["snapshots", "activate", "--build", "b1", "--yes"],
      TOKENS.OPERATOR,
    );
    expect([exit, body.error?.code]).toEqual([2, "control.capability-forbidden"]);
    expect(plane.calls).toEqual([]);
  });
});

describe("#1626: a change of these commands whose answer was lost", () => {
  it.each([
    [
      ["holds", "lift", "--tenant", "acme", "--thread", "t1", "--yes"],
      "holds list --thread t1",
      " --tenant acme",
    ],
    [["holds", "cancel", "--all-tenants", "--yes"], "holds list --all-tenants", ""],
    // an id that begins with a dash stays the option's value
    [["holds", "lift", "--thread=-t1", "--yes"], "holds list --thread=-t1", ""],
    [["steer", "t1", "x", "--tenant", "acme"], "threads history", " --tenant acme t1"],
    [["snapshots", "activate", "--build", "b1", "--yes"], "snapshots export", ""],
    [["erase", "cancel", "job-1", "--yes"], "erase status", " job-1"],
    [
      ["erase", "actor", "--tenant", "acme", "--actor", "emp-7", "--yes"],
      "erase actor --actor '<actor-id>' --tenant acme --dry-run",
      "",
    ],
  ])("%j: exit 9, asked once, and the command that shows the state", async (argv, check, rest) => {
    plane.answerWith = (req, res) => {
      if (req.method === "GET") {
        res.end('{"ok":true,"data":{"jobId":"job-1","status":"blocked"}}');
        return;
      }
      req.socket.destroy();
    };
    const { exit, body, stdout } = await plane.run(argv);
    expect([exit, body.error?.code]).toEqual([9, "remote.outcome-unknown"]);
    expect(body.error?.nextCommand).toBe(
      `agboss ${check} --remote ${plane.origin}/control/v1${rest}`,
    );
    expect(stdout).not.toContain("emp-7");
    expect(plane.asked.filter((one) => one.startsWith("POST"))).toHaveLength(1);
  });
});
