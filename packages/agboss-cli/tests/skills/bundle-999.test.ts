/**
 * #999: the sync is the whole bundle — every skill folder `@agboss/core` ships (`agboss`,
 * `agboss-pipeline`, `agboss-evolve`) — and it compares versions and revisions: a hash-verified newer
 * compatible revision is kept, a manifest without `revision` or `files` is `needs-sync` and rewritten, a newer
 * revision whose files no longer match its hashes is kept with `[skills.corrupt-revision]`, skills of a
 * newer core are kept with `[skills.newer-than-core]`, an upgrade of core upgrades the skills.
 * #1258: temporary folders dated far in the future are swept.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { LockClock } from "../../src/skills/lock-clock.js";
import { DEFAULT_LOCK } from "../../src/skills/lock.js";
import { hashOf, MANIFEST_FILE, readManifest } from "../../src/skills/manifest.js";
import { REAL_REPLACE_OPS, type ReplaceOps } from "../../src/skills/replace.js";
import * as status from "../../src/skills/status.js";
import {
  SkillsSyncStatus,
  SkillsWarningCode,
  type SkillSyncResult,
} from "../../src/skills/status.js";
import { statusSkills } from "../../src/skills/report.js";
import { skillsLines, syncSkills } from "../../src/skills/sync.js";
import { apiLineOf, compareVersions, withRevision } from "../../src/skills/versions.js";

const noHome = { home: (): undefined => undefined };
const NAMES = ["agboss", "agboss-evolve", "agboss-pipeline"] as const;

/** A project whose `@agboss/core` of `version` ships the three skills, each with two files. */
function project(version: string): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-bundle-"));
  shipCore(root, version);
  return root;
}

function shipCore(root: string, version: string): void {
  const core = join(root, "node_modules/@agboss/core");
  rmSync(join(core, "skills"), { recursive: true, force: true });
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@agboss/core", version }));
  for (const name of NAMES) {
    mkdirSync(join(core, "skills", name, "references"), { recursive: true });
    writeFileSync(join(core, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n${version}\n`);
    writeFileSync(join(core, "skills", name, "references/01.md"), `${name} reference ${version}\n`);
  }
}

const sync = (root: string, replace?: ReplaceOps) =>
  syncSkills({ root, isEnabled: true }, "skills sync", {
    ...noHome,
    ...(replace === undefined ? {} : { replace }),
  });
const folder = (root: string, name: string): string => join(root, ".agents/skills", name);

/** What an out-of-band update (#1000) leaves: a revision of this version, with its own hashes. */
function installRevision(root: string, name: string, version: string, revision: number): void {
  const files = {
    "SKILL.md": `newer ${name} rev ${String(revision)}\n`,
    "references/01.md": "x\n",
  };
  rmSync(folder(root, name), { recursive: true, force: true });
  mkdirSync(join(folder(root, name), "references"), { recursive: true });
  for (const [path, content] of Object.entries(files))
    writeFileSync(join(folder(root, name), path), content);
  const hashes = Object.fromEntries(Object.entries(files).map(([p, c]) => [p, hashOf(c)]));
  writeFileSync(
    join(folder(root, name), MANIFEST_FILE),
    JSON.stringify({
      version,
      apiLine: apiLineOf(version),
      revision,
      files: hashes,
    }),
  );
}

describe("#999: the result's shape", () => {
  it("result.skills is one entry per skill; the single-skill result and the folder constants are gone", () => {
    const done = sync(project("0.1.2"));

    expectTypeOf(done.result.skills).toEqualTypeOf<readonly SkillSyncResult[]>();
    // a sync's result is no longer one skill's: its version is on each skill
    expectTypeOf(done.result).not.toHaveProperty("version");
    // the one-folder constants are skillFolderOf(name) / claudeLinkOf(name)
    expectTypeOf(status).not.toHaveProperty("SKILLS_FOLDER");
    expectTypeOf(status).not.toHaveProperty("CLAUDE_SKILLS_LINK");
    expect(done.result.skills).toHaveLength(NAMES.length);
  });
});

describe("#999: versions", () => {
  it("compares versions, not strings, and names the API line", () => {
    expect(compareVersions("0.1.2", "0.1.10")).toBeLessThan(0);
    expect(compareVersions("0.2.0", "0.1.10")).toBeGreaterThan(0);
    expect(compareVersions("0.1.2-rc.1", "0.1.2")).toBeLessThan(0);
    expect(compareVersions("0.1.2", "0.1.2")).toBe(0);
    expect(compareVersions("nonsense", "0.1.2")).toBeUndefined();
    expect(apiLineOf("0.1.2")).toBe("0.1");
    expect(apiLineOf("x")).toBeUndefined();
    expect(withRevision("0.1.2", 3)).toBe("0.1.2+r3");
  });
});

describe("#999 AC1: every skill of the bundle", () => {
  it("installs and links all three, atomically each, and leaves third-party skills alone", () => {
    const root = project("0.1.2");
    mkdirSync(join(root, ".agents/skills/other-tool"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/other-tool/SKILL.md"), "mine");
    const swaps: string[] = [];
    const replace: ReplaceOps = {
      ...REAL_REPLACE_OPS,
      rename: (from, to) => {
        swaps.push(from);
        REAL_REPLACE_OPS.rename(from, to);
      },
    };

    const done = sync(root, replace);

    expect(done.result.status).toBe(SkillsSyncStatus.Synced);
    expect(done.result.skills.map((skill) => skill.name)).toEqual([...NAMES]);
    expect(done.result.skills.every((skill) => skill.status === SkillsSyncStatus.Installed)).toBe(
      true,
    );
    for (const name of NAMES) {
      expect(readFileSync(join(folder(root, name), "SKILL.md"), "utf8")).toContain(`name: ${name}`);
      expect(lstatSync(join(root, ".claude/skills", name)).isSymbolicLink()).toBe(true);
      expect(readManifest(folder(root, name))).toMatchObject({
        version: "0.1.2",
        apiLine: "0.1",
        revision: 0,
      });
    }
    expect(readFileSync(join(root, ".agents/skills/other-tool/SKILL.md"), "utf8")).toBe("mine");
    expect(existsSync(join(root, ".claude/skills/other-tool"))).toBe(false);
    // every swap's temporary folder carries its skill's name: backups are isolated per skill
    for (const name of NAMES)
      expect(swaps.some((path) => path.includes(`.agboss-skills-${name}-`))).toBe(true);
    expect(skillsLines(done)).toEqual(
      NAMES.map(
        (name) =>
          `skills: .agents/skills/${name} installed for agboss 0.1.2 (2 files) · linked .claude/skills/${name}`,
      ),
    );
  });

  it("a second sync is current for every skill and prints nothing", () => {
    const root = project("0.1.2");
    sync(root);

    const done = sync(root);

    expect(done.result.skills.map((skill) => skill.status)).toEqual([
      SkillsSyncStatus.Current,
      SkillsSyncStatus.Current,
      SkillsSyncStatus.Current,
    ]);
    expect(skillsLines(done)).toEqual([]);
  });

  it("a hand edit in one skill repairs that skill only", () => {
    const root = project("0.1.2");
    sync(root);
    writeFileSync(join(folder(root, "agboss-pipeline"), "SKILL.md"), "edited");

    const done = sync(root);

    expect(done.result.skills.map((skill) => skill.status)).toEqual([
      SkillsSyncStatus.Current,
      SkillsSyncStatus.Current,
      SkillsSyncStatus.Repaired,
    ]);
    expect(done.warnings.map((warning) => warning.code)).toEqual([SkillsWarningCode.LocalEdit]);
  });

  it("a manifest that is not a 0.1.2 manifest is overwritten from the bundle", () => {
    const root = project("0.1.2");
    sync(root);
    writeFileSync(join(folder(root, "agboss"), MANIFEST_FILE), '{ "files": "nonsense" }');

    const done = sync(root);

    expect(done.result.skills[0]?.status).toBe(SkillsSyncStatus.Updated);
    expect(readManifest(folder(root, "agboss"))?.version).toBe("0.1.2");
  });
});

describe("#999 AC2: revisions", () => {
  it("keeps a hash-verified newer revision of the same version, untouched and quiet", () => {
    const root = project("0.1.2");
    sync(root);
    installRevision(root, "agboss", "0.1.2", 3);

    const done = sync(root);

    expect(done.result.skills[0]).toMatchObject({
      status: SkillsSyncStatus.Preserved,
      version: "0.1.2",
      revision: 3,
      written: [],
    });
    expect(readFileSync(join(folder(root, "agboss"), "SKILL.md"), "utf8")).toBe(
      "newer agboss rev 3\n",
    );
    expect(done.warnings).toEqual([]);
    expect(skillsLines(done)).toEqual([]);
  });

  it("upgrading core upgrades the skills to the new version at revision 0", () => {
    const root = project("0.1.2");
    sync(root);
    installRevision(root, "agboss", "0.1.2", 3);
    shipCore(root, "0.1.3");

    const done = sync(root);

    expect(done.result.skills[0]).toMatchObject({
      status: SkillsSyncStatus.Updated,
      version: "0.1.3",
      revision: 0,
      previous: "0.1.2",
    });
    expect(readManifest(folder(root, "agboss"))).toMatchObject({ version: "0.1.3", revision: 0 });
  });

  it("a revision of another API line is not compatible: replaced", () => {
    const root = project("0.1.2");
    sync(root);
    installRevision(root, "agboss", "0.1.2", 3);
    const manifest = JSON.parse(
      readFileSync(join(folder(root, "agboss"), MANIFEST_FILE), "utf8"),
    ) as object;
    writeFileSync(
      join(folder(root, "agboss"), MANIFEST_FILE),
      JSON.stringify({ ...manifest, apiLine: "0.9" }),
    );

    expect(sync(root).result.skills[0]?.status).toBe(SkillsSyncStatus.Updated);
  });

  it("#999: a manifest without revision or files is needs-sync in status, and a sync rewrites it", () => {
    const root = project("0.1.2");
    sync(root);
    const manifestFile = join(folder(root, "agboss"), MANIFEST_FILE);
    writeFileSync(manifestFile, JSON.stringify({ version: "0.1.2" }));

    const status = statusSkills({ root, isEnabled: true }, undefined, noHome);
    const rewritten = sync(root);

    expect(status.result.skills[0]).toMatchObject({ name: "agboss", status: "needs-sync" });
    expect(rewritten.result.skills[0]?.status).toBe(SkillsSyncStatus.Updated);
    expect(readManifest(folder(root, "agboss"))).toMatchObject({ version: "0.1.2", revision: 0 });
    expect(sync(root).result.skills[0]?.status).toBe(SkillsSyncStatus.Current);
  });

  it("#999: a manifest that is not JSON is needs-sync too; the project's own files stay", () => {
    const root = project("0.1.2");
    sync(root);
    writeFileSync(join(folder(root, "agboss"), MANIFEST_FILE), "{ not json");
    mkdirSync(join(folder(root, "agboss"), "team"));
    writeFileSync(join(folder(root, "agboss"), "team/mine.md"), "mine");

    const done = sync(root);

    expect(done.result.skills[0]?.status).toBe(SkillsSyncStatus.Updated);
    expect(readFileSync(join(folder(root, "agboss"), "team/mine.md"), "utf8")).toBe("mine");
    expect(readManifest(folder(root, "agboss"))?.files).toBeDefined();
  });

  it("a newer revision whose file no longer matches its hash is kept, flagged with the recovery", () => {
    const root = project("0.1.2");
    sync(root);
    installRevision(root, "agboss", "0.1.2", 3);
    writeFileSync(join(folder(root, "agboss"), "SKILL.md"), "tampered");

    const done = sync(root);

    expect(done.result.skills[0]?.status).toBe(SkillsSyncStatus.Preserved);
    expect(readFileSync(join(folder(root, "agboss"), "SKILL.md"), "utf8")).toBe("tampered");
    expect(done.warnings).toEqual([
      expect.objectContaining({
        code: SkillsWarningCode.CorruptRevision,
        message: expect.stringMatching(
          /SKILL\.md no longer matches its hashes.*remove \.agents\/skills\/agboss and run npx agboss skills sync/,
        ),
      }),
    ]);
  });

  it("skills of a newer core are kept with [skills.newer-than-core], nothing crashes", () => {
    const root = project("0.1.2");
    sync(root);
    installRevision(root, "agboss", "0.1.3", 0);

    const done = sync(root);

    expect(done.result.skills[0]).toMatchObject({ status: SkillsSyncStatus.Preserved });
    expect(done.result.skills[0]?.version).toBe("0.1.3");
    expect(readFileSync(join(folder(root, "agboss"), "SKILL.md"), "utf8")).toBe(
      "newer agboss rev 0\n",
    );
    expect(done.warnings.map((warning) => warning.code)).toEqual([SkillsWarningCode.NewerThanCore]);
  });
});

describe("#999: leftovers belong to their skill", () => {
  it("a crash between the swap's renames restores the leftover of that skill, not another's", () => {
    const root = project("0.1.2");
    sync(root);
    // the pipeline skill's folder was moved aside by a crashed swap; the evolve leftover is another skill's
    const aside = join(root, ".agents/.agboss-skills-agboss-pipeline-aabbccdd-old");
    REAL_REPLACE_OPS.rename(folder(root, "agboss-pipeline"), aside);
    mkdirSync(join(root, ".agents/.agboss-skills-agboss-evolve-11223344"), { recursive: true });
    writeFileSync(join(aside, "notes.md"), "my notes");

    sync(root);

    expect(readFileSync(join(folder(root, "agboss-pipeline"), "notes.md"), "utf8")).toBe(
      "my notes",
    );
    expect(existsSync(aside)).toBe(false);
  });
});

describe("#1258: dates ahead of the clock", () => {
  const yearAhead = (path: string): void => {
    const when = new Date(Date.now() + 365 * 24 * 3600 * 1000);
    utimesSync(path, when, when);
  };

  it("a swap's leftover dated a year ahead is swept at once", () => {
    const root = project("0.1.2");
    sync(root);
    const leftover = join(root, ".agents/.agboss-skills-agboss-0a0a0a0a");
    mkdirSync(leftover);
    yearAhead(leftover);

    sync(root);

    expect(existsSync(leftover)).toBe(false);
  });

  it("a leftover dated a few seconds ahead (a clock skew) is a run in progress: kept", () => {
    const root = project("0.1.2");
    sync(root);
    const leftover = join(root, ".agents/.agboss-skills-agboss-0a0a0a0a");
    mkdirSync(leftover);
    const when = new Date(Date.now() + 5_000);
    utimesSync(leftover, when, when);

    sync(root);

    expect(existsSync(leftover)).toBe(true);
  });

  it("a future-dated leftover that holds the project's own files is kept and named", () => {
    const root = project("0.1.2");
    sync(root);
    const leftover = join(root, ".agents/.agboss-skills-agboss-0a0a0a0a");
    mkdirSync(leftover);
    writeFileSync(join(leftover, "mine.md"), "mine");
    yearAhead(leftover);

    const done = sync(root);

    expect(existsSync(leftover)).toBe(true);
    expect(done.warnings.map((warning) => warning.code)).toContain(SkillsWarningCode.UnmanagedFile);
  });

  it("a lock's -new- folder dated a year ahead is dated now on first sight, then ages out", () => {
    const root = project("0.1.2");
    sync(root);
    const fresh = join(root, ".agents/.agboss-skills-lock-new-deadbeef");
    mkdirSync(fresh);
    yearAhead(fresh);
    let offset = 0;
    const clock: LockClock = {
      wall: () => Date.now() + offset,
      mono: () => 1_000_000 + offset,
      sleep: () => undefined,
    };
    const lock = { ...DEFAULT_LOCK, clock };

    syncSkills({ root, isEnabled: true }, "skills sync", { ...noHome, lock });
    expect(existsSync(fresh)).toBe(true);
    expect(lstatSync(fresh).mtimeMs).toBeLessThan(Date.now() + 60_000);

    offset = DEFAULT_LOCK.staleMs + 1_000;
    syncSkills({ root, isEnabled: true }, "skills sync", { ...noHome, lock });
    expect(existsSync(fresh)).toBe(false);
    expect(readdirSync(join(root, ".agents")).filter((name) => name.includes("-new-"))).toEqual([]);
  });
});
