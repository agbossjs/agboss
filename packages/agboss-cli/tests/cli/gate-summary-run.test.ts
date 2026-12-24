/**
 * #1629: `agboss gate run --pr` writes its verdict where it was invoked from — never into the tree under review — and keeps
 * `--json`'s stdout a single envelope; the summary's flags are refused before any stage runs.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

/** A trusted checkout with a pull request's tree in `./pr`, which has a policy and nothing else. */
function workspace(): { readonly trusted: string; readonly pr: string } {
  const trusted = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-summary-run-")));
  const pr = join(trusted, "pr");
  mkdirSync(join(pr, "src"), { recursive: true });
  writeFileSync(
    join(pr, "package.json"),
    JSON.stringify({ name: "desk", agboss: { application: "src/desk.application.ts" } }),
  );
  writeFileSync(join(pr, "gates.yaml"), "gates:\n  pull-request: {}\n");
  writeProjectTsconfig(pr);
  writeFileSync(join(pr, "src", "desk.application.ts"), "export {};\n");
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
      cwd: pr,
      stdio: "ignore",
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-f", "package.json", "gates.yaml", "tsconfig.json", "src");
  git("commit", "-q", "-m", "base");
  return { trusted, pr };
}

const RUN = ["gate", "run", "pull-request", "--pr", "pr", "--json"] as const;

describe("#1629: gate run --pr and the verdict summary", () => {
  it("--summary is written in the trusted workspace, never in the pull request's tree; stdout stays the one JSON envelope", async () => {
    const { trusted, pr } = workspace();

    const call = await agboss([...RUN, "--summary", "verdict.md"], trusted);

    expect(call.code, call.stderr).toBe(0);
    expect(JSON.parse(call.stdout)).toMatchObject({ schema: 1 });
    expect(call.stdout).not.toContain("<details>");
    expect(envelope(call).result).toMatchObject({ trigger: "pull-request" });
    const text = readFileSync(join(trusted, "verdict.md"), "utf8");
    expect(text).toContain("<details>");
    expect(text).toContain(
      "(Trusted Base Verification)</strong> · passed (deferred to candidate step: language",
    );
    expect(text).not.toContain("##");
    expect(existsSync(join(pr, "verdict.md"))).toBe(false);
  });

  it("a failed trust check is told open, with its code, and appended to GITHUB_STEP_SUMMARY by itself; the exit code is the gate's", async () => {
    const { trusted } = workspace();
    const file = join(trusted, "step.md");
    const env = { AGBOSS_SIGNERS_ROOT: "0".repeat(64), GITHUB_STEP_SUMMARY: file };

    const first = await agboss([...RUN], trusted, env);
    const second = await agboss([...RUN, "--no-summary"], trusted, env);

    expect(first.code).toBe(7);
    expect(second.code).toBe(7);
    const text = readFileSync(file, "utf8");
    expect(
      text.match(
        /## ❌ AGBoss Gate — pull-request \(Trusted Base Verification\) \(exit 7: ` gate.failed `\)/gu,
      ),
    ).toHaveLength(1);
    expect(text).toContain("| File | Code | Item | Next Step |");
    expect(text).toContain("| ` gate ` | failed | ` 7 ` |");
  });

  it("an unwritable GITHUB_STEP_SUMMARY is a warning, and the verdict's exit code stands", async () => {
    const { trusted } = workspace();

    const call = await agboss([...RUN], trusted, { GITHUB_STEP_SUMMARY: trusted });

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).warnings as string[]).toContain(
      "summary: GITHUB_STEP_SUMMARY not written (EISDIR)",
    );
  });

  it("an unwritable --summary is exit 2", async () => {
    const { trusted } = workspace();

    const call = await agboss([...RUN, "--summary", "pr"], trusted);

    expect(call.code).toBe(2);
  });

  it("--summary with --no-summary is exit 2 before any stage runs: nothing is written", async () => {
    const { trusted } = workspace();

    const call = await agboss([...RUN, "--summary", "v.md", "--no-summary"], trusted);

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("--summary and --no-summary are exclusive");
    expect(existsSync(join(trusted, "v.md"))).toBe(false);
  });

  it("a GITHUB_STEP_SUMMARY in the project's .env is not the process's: it is never written", async () => {
    const { trusted, pr } = workspace();
    const planted = join(trusted, "planted.md");
    writeFileSync(join(pr, ".env"), `GITHUB_STEP_SUMMARY=${planted}\n`);
    writeFileSync(join(trusted, ".env"), `GITHUB_STEP_SUMMARY=${planted}\n`);

    const call = await agboss([...RUN], trusted);

    expect(call.code, call.stderr).toBe(0);
    expect(existsSync(planted)).toBe(false);
  });
});
