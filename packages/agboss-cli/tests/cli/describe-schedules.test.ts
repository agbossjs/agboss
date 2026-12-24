/** #1615 AC1, M1: `agboss describe` lists a schedule with its cadence, calendar, overlap policy and next 3 firings. */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const PROJECT = fileURLToPath(new URL("../fixtures/cli/schedules/", import.meta.url));
const APPLICATION = ["--application", "schedules.application.ts"];
const INSTANT = String.raw`\d{4}-\d\d-\d\dT\d\d:00:00\.000Z`;

describe("#1615 agboss describe: the schedules", () => {
  it("the declaration, then the next three firings, in working time and in order", async () => {
    const call = await agboss(["describe", ...APPLICATION], PROJECT);

    expect(call).toMatchObject({ code: 0, stderr: "" });
    expect(call.stdout).toContain(
      '  morning-digest-schedule: cron "0 9 * * *" in Europe/Berlin → digest-workflow (tick-workflow-start) · calendar working-week (skip) · overlap buffer-one · misfire fire-latest-within-grace (15 min)\n',
    );
    const next = new RegExp(`^    next (${INSTANT}), (${INSTANT}), (${INSTANT})$`, "m").exec(
      call.stdout,
    );
    const instants = (next?.slice(1) ?? []).map((text) => new Date(text));
    expect(instants).toHaveLength(3);
    expect([...instants].sort((a, b) => a.getTime() - b.getTime())).toEqual(instants);
    for (const at of instants) expect([1, 2, 3, 4, 5]).toContain(at.getUTCDay());
  });

  it("--json gives the declaration, and no instant that changes with the clock", async () => {
    const call = await agboss(["describe", "--json", ...APPLICATION], PROJECT);

    expect(envelope(call)).toMatchObject({
      ok: true,
      result: {
        application: {
          schedules: [{ name: "morning-digest-schedule", overlapPolicy: "buffer-one" }],
        },
      },
    });
    expect(call.stdout).not.toMatch(new RegExp(INSTANT));
  });
});
