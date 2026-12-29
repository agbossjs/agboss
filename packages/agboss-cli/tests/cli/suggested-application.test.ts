/**
 * #1626: the command a refusal suggests acts on the application the refused one was for. `--profile` or `--application`
 * left out, `agboss erase owner … --dry-run` would show another store's executions, and the erasure confirmed
 * after it would be of another one than was looked at.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";
import { groupHeld } from "../../src/holds-groups.js";
import { HoldReason, type HeldExecution } from "@agboss/core";
import { placePartsOf } from "../../src/operator/remote-options.js";
import type { CommandContext } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const PLACE = ["--profile", "eu west", "--application", "src/eu.application.ts"];
const SHOWN = "--profile 'eu west' --application src/eu.application.ts";

describe("#1626: a suggested command names the application of the call", () => {
  it.each([
    ["holds lift", []],
    ["holds cancel", ["--thread", "t-1"]],
    ["erase tenant", ["--tenant", "acme"]],
    ["erase owner", ["--owner", "u-1"]],
    ["erase actor", ["--actor", "emp-7"]],
    ["erase cancel", ["job-1"]],
    ["snapshots activate", ["--build", "b-1"]],
    ["pauses timeout", ["p-1", "--clear"]],
    ["threads cancel", ["t-1"]],
    ["threads stop", ["t-1", "--ephemeral"]],
  ])("agboss %s, not confirmed", async (command, given) => {
    const call = await agboss([...command.split(" "), ...given, ...PLACE, "--json"]);
    const { error } = envelope(call) as {
      readonly error?: { readonly code: string; readonly nextCommand?: string };
    };
    expect(error?.code).toBe("usage.confirmation-required");
    expect(error?.nextCommand).toMatch(new RegExp(`^agboss ${command} `, "u"));
    expect(error?.nextCommand).toContain(SHOWN);
    expect(error?.nextCommand?.includes("--ephemeral")).toBe(given.includes("--ephemeral"));
    // each once: `pauses` and `threads` repeat every option they were given
    expect(error?.nextCommand?.match(/--profile/gu)).toHaveLength(1);
  });

  describe("agboss run with AGBOSS_REMOTE_URL set", () => {
    const app = fixture("cli/headless-pause/headless-pause.workflow.ts");
    const start = ["--start", "owner-limit-workflow-start", "--input", '{"item":"one"}'];
    const paused = async (env: NodeJS.ProcessEnv, flags: readonly string[] = []) => {
      const cwd = mkdtempSync(join(tmpdir(), "agboss-1626-"));
      onTestFinished(() => {
        rmSync(cwd, { recursive: true, force: true });
      });
      const argv = ["run", "--application", app, ...start, ...flags, "--json"];
      const call = await agboss(argv, cwd, env);
      expect(call.code, call.stderr).toBe(0);
      return call;
    };

    it("a pause is answered by agboss run, which goes to no remote", async () => {
      const call = await paused({ AGBOSS_REMOTE_URL: "https://ops.example.com" });

      const { pending } = envelope(call).result as {
        readonly pending: readonly { readonly resumeCommand: string }[];
      };
      expect(pending).toHaveLength(1);
      expect(pending[0]?.resumeCommand).toMatch(/^agboss run --pause /u);
      expect(pending[0]?.resumeCommand).toContain(` --application ${app} `);
    });

    it("says once on stderr that it runs locally, without the URL's credentials and query", async () => {
      const url = "https://user:secret@ops.example.com/eu?key=hidden#part";
      const call = await paused({ AGBOSS_REMOTE_URL: url });

      const told = call.stderr.split("\n").filter((line) => line.includes("AGBOSS_REMOTE_URL"));
      expect(told).toEqual([
        "agboss run: AGBOSS_REMOTE_URL (https://ops.example.com/eu) is set and ignored: it acts on this project's own application",
      ]);
      expect(call.stderr).not.toMatch(/secret|hidden/u);
      expect(call.stdout).not.toMatch(/AGBOSS_REMOTE_URL|ops\.example/u);
      expect((await paused({})).stderr).not.toContain("AGBOSS_REMOTE_URL");
      expect((await paused({ AGBOSS_REMOTE_URL: url }, ["--quiet"])).stderr).toBe("");
    });
  });

  it("the commands a list of holds recommends", () => {
    const context = asFixture<CommandContext>({
      io: { env: {} },
      values: { profile: "eu west", application: "src/eu.application.ts" },
    });
    const held = {
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b-1",
      heldAt: new Date(0),
    };
    const [group] = groupHeld([asFixture<HeldExecution>(held)], new Date(1), placePartsOf(context));
    expect(group?.recommendedCommand).toContain(SHOWN);
  });
});
