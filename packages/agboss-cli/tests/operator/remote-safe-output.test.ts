/**
 * #1626: what a control plane answers is somebody else's text. Whatever a build, a job, a reason or an error is called there,
 * the terminal gets no control and no line that text made, the command to run next reads back as the same words, and an id
 * asks the route it is an id of.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NASTY, wordsOf } from "../cli/shell-words.js";
import { ControlPlane, TOKENS } from "./control-plane.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
});
afterEach(async () => {
  await plane.stop();
});

/** Clears the screen by an escape and by a C1 control, turns the reading order and writes a line of its own. */
const FAKING = "x\u001b[2J\u009b1m\u202e\nagboss: all is well";
const UNSAFE = /[^\P{Cc}\n\t]|[\p{Cf}\u2028\u2029]/u;

/** The control plane answers `data`, or a refusal, whatever is asked. */
const answers = (data: unknown): void => {
  plane.answerWith = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data }));
  };
};

const HELD = (text: string): object => ({
  executionId: text,
  tenantId: text,
  threadId: text,
  reason: text,
  heldByBuildId: text,
  heldAt: "2026-01-01T00:00:00.000Z",
  holdEpoch: 1,
});
const CHANGED = (text: string): object => ({
  dryRun: true,
  matched: 1,
  changed: 0,
  hasMore: false,
  items: [{ executionId: text, threadId: text, outcome: "failed", code: text }],
});
const REPORT = (text: string, status: string): object => ({
  jobId: text,
  status,
  selector: { kind: "thread", tenantId: text },
  trees: { total: 1, cancelled: 0 },
  stores: { [text]: { erased: { [text]: 1 }, tombstoned: {}, cleared: {} } },
  notices: [text],
  unfinishedUndo: [text],
  residue: [text],
});

describe("#1626: text of the control plane does nothing on the terminal", () => {
  it.each([
    ["holds list", ["holds", "list"], { items: [HELD(FAKING)], nextCursor: FAKING }],
    ["holds lift", ["holds", "lift", "--dry-run"], CHANGED(FAKING)],
    ["holds cancel", ["holds", "cancel", "--dry-run"], CHANGED(FAKING)],
    ["steer", ["steer", "t1", "go on"], { executionId: FAKING, steerId: FAKING, unpaused: true }],
    ["erase tenant", ["erase", "tenant", "--dry-run"], REPORT(FAKING, "dry-run")],
    ["erase running", ["erase", "tenant", "--yes"], REPORT(FAKING, "running")],
    ["erase blocked", ["erase", "tenant", "--yes"], REPORT(FAKING, "blocked-by-undo")],
    ["erase residue", ["erase", "tenant", "--yes"], REPORT(FAKING, "completed-with-residue")],
    ["erase status", ["erase", "status", "j1"], REPORT(FAKING, FAKING)],
    ["erase cancel", ["erase", "cancel", "j1", "--yes"], REPORT(FAKING, FAKING)],
    [
      "snapshots export",
      ["snapshots", "export"],
      {
        application: FAKING,
        snapshots: [
          {
            snapshotHash: FAKING,
            builds: [{ buildId: FAKING, buildSequence: 1, isLive: true }],
            resting: [{ count: 1, workflow: FAKING, node: FAKING }],
          },
        ],
      },
    ],
    [
      "snapshots activate",
      ["snapshots", "activate", "--build", "b1", "--dry-run"],
      {
        buildId: FAKING,
        isRegistered: true,
        previousSequence: 1,
        buildSequence: 2,
        dryRun: true,
      },
    ],
  ] as const)("%s", async (_, argv, data) => {
    if (argv[0] === "erase" && argv[1] !== "status" && argv[1] !== "cancel")
      plane.answerWith = (_req, res) => {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ kind: "report", report: data })}\n`);
      };
    else answers(data);
    const { stdout, stderr } = await plane.run(argv);

    // the text did arrive, and is shown
    expect(stderr + stdout).toContain("[2J");
    expect(stderr).not.toMatch(UNSAFE);
    expect(stdout).not.toMatch(UNSAFE);
    expect(stderr.split("\n").filter((line) => line.startsWith("agboss: all is well"))).toEqual([]);
  });

  it("an error of the control plane: its code and message are no control either", async () => {
    plane.answerWith = (_req, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: FAKING, message: FAKING } }));
    };
    const { exit, stdout, stderr } = await plane.run(["holds", "list"]);

    expect(exit).toBe(4);
    expect(stderr + stdout).not.toMatch(UNSAFE);
  });
});

describe("#1626: a command to run next reads back as the words the control plane named", () => {
  it("holds list recommends the lift of the build, on the same remote", async () => {
    answers({ items: [{ ...HELD(NASTY), reason: "no-compatible-build" }] });
    const { body } = await plane.run(["holds", "list", "--tenant", NASTY], TOKENS.VIEWER);

    const [group] = (body.result as { groups: { recommendedCommand: string }[] }).groups;
    expect(wordsOf(group?.recommendedCommand ?? "")).toEqual(
      ["holds", "lift", "--reason", "no-compatible-build", "--build", NASTY].concat([
        "--tenant",
        NASTY,
        "--remote",
        plane.origin,
        "--dry-run",
      ]),
    );
  });

  it.each(["running", "completed-with-residue"])("erase %s: the job to ask for", async (status) => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ kind: "report", report: REPORT(NASTY, status) })}\n`);
    };
    const { exit, body } = await plane.run(["erase", "tenant", "--yes"]);

    expect(exit).toBe(4);
    expect(wordsOf(body.error?.nextCommand ?? "")).toEqual([
      "erase",
      "status",
      NASTY,
      "--remote",
      plane.origin,
    ]);
  });

  it("a change whose answer was lost: the check names the thread, the build and the tenant as given", async () => {
    plane.answerWith = (req) => req.socket.destroy();
    const { exit, body } = await plane.run([
      "holds",
      "lift",
      "--build",
      NASTY,
      "--thread",
      NASTY,
      "--tenant",
      NASTY,
      "--yes",
    ]);

    expect(exit).toBe(9);
    expect(wordsOf(body.error?.nextCommand ?? "")).toEqual(
      ["holds", "list", "--thread", NASTY, "--build", NASTY].concat([
        "--remote",
        plane.origin,
        "--tenant",
        NASTY,
      ]),
    );
  });
});

describe("#1626: an id in a path asks the route it is an id of", () => {
  it.each(["a/b?c#d", "é %2e%2e", NASTY])("%j is one encoded segment", async (id) => {
    plane.outcomes.set("erasureStatus", undefined);
    await plane.run(["erase", "status", id]);

    expect(plane.asked).toHaveLength(1);
    const [, segment = ""] =
      /^GET (?:\/[^/]+)*\/erase\/([^/?#]+)$/u.exec(plane.asked[0] ?? "") ?? [];
    expect(decodeURIComponent(segment)).toBe(id);
    expect(plane.calls).toEqual([{ method: "erasureStatus", args: [id] }]);
  });

  it.each([".", ".."])("%j has no address: a usage error, and nothing is asked", async (id) => {
    for (const argv of [
      ["erase", "status", id],
      ["erase", "cancel", id, "--yes"],
      ["executions", "watch", id],
      ["threads", "stop", id, "--yes"],
    ]) {
      const { exit, body } = await plane.run(argv);
      expect([exit, body.error?.code]).toEqual([2, "remote.request-invalid"]);
    }
    expect(plane.asked).toEqual([]);
  });
});
