/**
 * #1465: `agboss check --against <file>` also reads the resume snapshot a `describe --json` file carries (or an export
 * of a store's live snapshots, with the number of executions resting at each point), and names every point at which an
 * execution of that earlier build cannot continue under this one — before the deployment, with its count (exit 6).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const COMPATIBLE = fixture("../federation/fixtures/compatible-billing.workflow.ts");
const CHANGED = fixture("../federation/fixtures/changed-billing.workflow.ts");

interface CheckResult {
  readonly checks: readonly string[];
  readonly problems: readonly { file: string; code: string; message: string }[];
}

/** A folder holding the `describe --json` of `application`, as an earlier build published it. */
async function earlierBuild(application: string): Promise<{ cwd: string; text: string }> {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-resume-"));
  const described = await agboss(["describe", "--application", application, "--json"], cwd);
  expect(described.code).toBe(0);
  mkdirSync(join(cwd, "snapshots"));
  writeFileSync(join(cwd, "snapshots", "build.json"), described.stdout);
  return { cwd, text: described.stdout };
}

describe("agboss describe --json: the resume snapshot", () => {
  it("carries the format, the hash and every workflow's contracts", async () => {
    const { text } = await earlierBuild(COMPATIBLE);

    const { result } = JSON.parse(text) as {
      result: {
        snapshotFormatVersion: number;
        snapshotHash: string;
        workflows: { name: string; resumeContracts: { nodes: Record<string, unknown> } }[];
      };
    };

    expect(result.snapshotFormatVersion).toBe(2);
    expect(result.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(result.workflows[0]?.resumeContracts.nodes ?? {})).toContain(
      "billing-desk-agent",
    );
  });
});

describe("agboss check --against: the resume layer", () => {
  it("the same build: nothing to report", async () => {
    const { cwd } = await earlierBuild(COMPATIBLE);

    const call = await agboss(
      ["check", "--against", "snapshots", "--application", COMPATIBLE, "--json"],
      cwd,
    );

    expect(call.code).toBe(0);
    expect((envelope(call).result as CheckResult).problems).toEqual([]);
  });

  it("a build that cannot continue an execution of the earlier one: each resting point, its code and reason, exit 6", async () => {
    const { cwd } = await earlierBuild(COMPATIBLE);

    const call = await agboss(
      ["check", "--against", "snapshots", "--application", CHANGED, "--json"],
      cwd,
    );

    expect(call.code).toBe(6);
    const result = envelope(call).result as CheckResult;
    const resume = result.problems.filter((problem) => problem.code.startsWith("resume."));
    expect(resume.length).toBeGreaterThan(0);
    expect(resume.map((problem) => problem.message).join("\n")).toContain(
      "billing-workflow › billing-desk-agent",
    );
  });

  it("an export of live snapshots names how many executions rest at each point, and lists only those points", async () => {
    const { cwd, text } = await earlierBuild(COMPATIBLE);
    const { result } = JSON.parse(text) as {
      result: {
        workflows: { name: string; resumeContracts: unknown }[];
        application: { name: string };
        snapshotFormatVersion: number;
      };
    };
    const snapshot = {
      snapshotFormatVersion: result.snapshotFormatVersion,
      application: result.application.name,
      workflows: Object.fromEntries(result.workflows.map((one) => [one.name, one.resumeContracts])),
    };
    const exported = {
      schema: 1,
      command: "snapshots export",
      result: {
        application: result.application.name,
        snapshots: [
          {
            snapshot,
            resting: [{ workflow: "billing-workflow", node: "billing-desk-agent", count: 14 }],
          },
        ],
      },
    };
    mkdirSync(join(cwd, "live"));
    writeFileSync(join(cwd, "live", "export.json"), JSON.stringify(exported));

    const call = await agboss(
      ["check", "--against", "live", "--application", CHANGED, "--json"],
      cwd,
    );

    expect(call.code).toBe(6);
    const messages = (envelope(call).result as CheckResult).problems
      .filter((problem) => problem.code.startsWith("resume."))
      .map((problem) => problem.message);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).toContain("billing-workflow › billing-desk-agent");
      expect(message).toContain("14 executions rest here");
    }
  });

  it("a snapshot of a newer format than this build reads is named, never guessed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-resume-"));
    mkdirSync(join(cwd, "snapshots"));
    writeFileSync(
      join(cwd, "snapshots", "future.json"),
      JSON.stringify({
        schema: 1,
        command: "snapshots export",
        result: {
          snapshots: [
            {
              snapshot: {
                snapshotFormatVersion: 3,
                application: "billing-application",
                workflows: {},
              },
            },
          ],
        },
      }),
    );

    const call = await agboss(
      ["check", "--against", "snapshots", "--application", COMPATIBLE, "--json"],
      cwd,
    );

    expect(call.code).toBe(6);
    expect(
      (envelope(call).result as CheckResult).problems.map((problem) => problem.code),
    ).toContain("resume.newer-snapshot-format");
  });
});
