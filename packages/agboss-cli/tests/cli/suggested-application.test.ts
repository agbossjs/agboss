/**
 * #1626: the command a refusal suggests acts on the application the refused one was for. `--profile` or `--application`
 * left out, `agboss erase owner … --dry-run` would show another store's executions, and the erasure confirmed
 * after it would be of another one than was looked at.
 */
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";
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
    ["erase tenant", []],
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
