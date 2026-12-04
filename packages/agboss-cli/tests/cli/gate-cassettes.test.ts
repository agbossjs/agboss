/**
 * #395 PR 4, #1464: `agboss gate check` reads the repository's cassettes — every `*.cassette.json`
 * under the project compared with the application's components, without running a test: a changed
 * component is `vcr.stale-cassette` (exit 7, the project gate's), a version 1 cassette is unreadable
 * (re-record it), a fresh one passes. `agboss check` never reads them: the language reads the source alone.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envelope, fixture, agboss } from "./agboss.js";

const WORKFLOW = fixture("test-workflow/test.workflow.ts");

interface CheckResult {
  readonly checks: readonly string[];
  readonly problems: readonly { file: string; code: string; message: string }[];
}

/** A project directory holding one cassette with one recorded call of `component`, and a policy that declares cassettes. */
function projectWith(
  component: string,
  hashes: { promptHash?: string },
  version: 1 | 2 = 2,
  policy = "cassettes: {}\n",
): string {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-cassettes-"));
  if (policy !== "") writeFileSync(join(cwd, "gates.yaml"), policy);
  mkdirSync(join(cwd, "tests", "__snapshots__"), { recursive: true });
  const interaction = {
    kind: "chat",
    key: `agent:${component}`,
    request: "0",
    reply: { content: "ok" },
    ...(version === 2 ? { component, ...hashes } : {}),
  };
  writeFileSync(
    join(cwd, "tests", "__snapshots__", "run.cassette.json"),
    JSON.stringify({ version, interactions: [interaction] }),
  );
  return cwd;
}

describe("agboss gate check: the cassettes", () => {
  it("a changed component: vcr.stale-cassette naming it and how to re-record, exit 7", async () => {
    const cwd = projectWith("coder-agent", { promptHash: "0000000000000000" });

    const call = await agboss(
      ["gate", "check", "pull-request", "--application", WORKFLOW, "--json"],
      cwd,
    );

    expect(call.code).toBe(7);
    const result = envelope(call).result as CheckResult;
    expect(result.checks).toContain("cassettes");
    expect(result.problems).toEqual([
      {
        file: join("tests", "__snapshots__", "run.cassette.json"),
        code: "vcr.stale-cassette",
        message: expect.stringMatching(
          /^coder-agent changed since it was recorded \(prompt\) — re-record its stale interactions with AGBOSS_VCR_MODE=record-stale npm test/,
        ),
      },
    ]);
  });

  it("a project that declared no cassettes is told nothing about them (AC2)", async () => {
    const cwd = projectWith("coder-agent", { promptHash: "0000000000000000" }, 2, "");

    const call = await agboss(["gate", "check", "pull-request", "--application", WORKFLOW], cwd);

    expect(call.code, call.stderr).toBe(0);
    expect(call.stdout).not.toContain("cassettes:");
  });

  it("a version 1 cassette is unreadable: test.cassette-missing with the re-record command, exit 7; agboss check reads no cassette", async () => {
    const cwd = projectWith("coder-agent", {}, 1);

    const checked = await agboss(
      ["gate", "check", "pull-request", "--application", WORKFLOW, "--json"],
      cwd,
    );
    const plain = await agboss(["check", "--application", WORKFLOW], cwd);

    expect(checked.code).toBe(7);
    expect((envelope(checked).result as CheckResult).problems).toEqual([
      {
        file: join("tests", "__snapshots__", "run.cassette.json"),
        code: "test.cassette-missing",
        message: expect.stringContaining("is a version 1 cassette"),
      },
    ]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).not.toContain("cassettes:");
  });
});
