/**
 * #1626 (ADR-0047): an emergency change that ran while the instance could not write its audit entry. The CLI says so on stderr and in
 * the envelope (`auditDegraded`), whatever became of the change, and says nothing of it otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ControlPlane } from "./control-plane.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
  for (const method of ["stop", "pause", "cancel"]) plane.outcomes.set(method, { threadId: "t1" });
});
afterEach(async () => {
  await plane.stop();
});

const WARNING = "without its audit entry";

const ARGV = {
  stop: ["threads", "stop", "t1", "--yes"],
  pause: ["threads", "pause", "t1"],
  cancel: ["threads", "cancel", "t1", "--yes"],
};

describe("#1626: x-agboss-audit-degraded", () => {
  it.each(Object.entries(ARGV))(
    "threads %s ran with the log down: a warning on stderr and auditDegraded in the envelope",
    async (_verb, argv) => {
      plane.infrastructure.isLogTaking = false;
      const { exit, body, stderr } = await plane.run(argv);
      expect(exit, stderr).toBe(0);
      expect(body).toMatchObject({ ok: true, auditDegraded: true });
      expect(body.warnings.join()).toContain(WARNING);
      expect(stderr.split(WARNING)).toHaveLength(2);
    },
  );

  it("--quiet does not hide it: it is no progress line", async () => {
    plane.infrastructure.isLogTaking = false;
    const { stderr } = await plane.run([...ARGV.stop, "--quiet"]);
    expect(stderr).toContain(WARNING);
  });

  it("is said when the change was refused or its answer was cut off, too", async () => {
    plane.infrastructure.isLogTaking = false;
    plane.outcomes.set("stop", new Error("x"));
    const failed = await plane.run(ARGV.stop);
    expect(failed.body).toMatchObject({
      ok: false,
      auditDegraded: true,
      error: { code: "remote.outcome-unknown" },
    });
    expect(failed.stderr).toContain(WARNING);
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "x-agboss-audit-degraded": "true", "content-length": "500" });
      res.write('{"ok":true,', () => {
        res.destroy();
      });
    };
    const cut = await plane.run(ARGV.stop);
    expect(cut.body).toMatchObject({
      auditDegraded: true,
      error: { code: "remote.outcome-unknown", exitCode: 9 },
    });
  });

  it("says nothing when the entry was written, and a change that needs its entry does not run", async () => {
    const { body, stderr } = await plane.run(ARGV.stop);
    expect(body.warnings).toEqual([]);
    expect(body).not.toHaveProperty("auditDegraded");
    expect(stderr).not.toContain(WARNING);
    plane.infrastructure.isLogTaking = false;
    const lift = await plane.run(["holds", "lift", "--thread", "t1", "--yes"]);
    expect([lift.exit, lift.body.error?.code]).toEqual([1, "remote.audit-unavailable"]);
    expect(lift.body).not.toHaveProperty("auditDegraded");
  });
});
