/**
 * #998 security: what our own tools create under `.agboss` is private whatever the shell's umask, so
 * `agboss run` never refuses state that `agboss check` (or an earlier `run`) made.
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const writableByOthers = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true, recursive: true }).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    return (statSync(path).mode & 0o022) === 0 ? [] : [path];
  });

describe("state created under umask 002", () => {
  it("agboss check, then agboss run, succeed with no chmod, and nothing under .agboss is group-writable", async () => {
    if (!isMainThread) {
      expect(isMainThread).toBe(false);
      return;
    }
    const project = mkdtempSync(join(tmpdir(), "agboss-umask-"));
    folders.push(project);
    const application = fixture("cli/headless-pause/headless-pause.workflow.ts");
    writeFileSync(join(project, "package.json"), JSON.stringify({ agboss: { application } }));
    const previous = process.umask(0o002);
    try {
      const checked = await agboss(["check"], project);
      expect(checked.code, checked.stderr).toBe(0);
      expect(statSync(join(project, ".agboss", "types.d.ts")).isFile()).toBe(true);
      const ran = await agboss(
        ["run", "--start", "echo-turn-workflow-start", "hello", "--json"],
        project,
      );
      expect(ran.code, ran.stderr).toBe(0);
      expect(envelope(ran).result).toMatchObject({ status: "finished" });
      const again = await agboss(
        ["run", "--start", "echo-turn-workflow-start", "again", "--json"],
        project,
      );
      expect(again.code, again.stderr).toBe(0);
    } finally {
      process.umask(previous);
    }
    expect(writableByOthers(join(project, ".agboss"))).toEqual([]);
    expect(statSync(join(project, ".agboss", "cli.sqlite")).mode & 0o777).toBe(0o600);
  });
});
