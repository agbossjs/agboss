/**
 * #999: `agboss --version` (`-v`, `--json`) reports `{ cliVersion, coreVersion, skills }`;
 * `agboss skills sync` writes the bundle, `agboss skills status` reads it and writes nothing, and
 * both warn `[skills.cli-version-mismatch]` when the CLI and the project's core are not one release.
 * `agboss help --json` carries the same `versions`.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { cliSkillsSource } from "../../src/skills/source.js";
import { agboss, envelope } from "./agboss.js";

const BUNDLE_NAMES = cliSkillsSource()?.skills.map((skill) => skill.name) ?? [];

const REFERENCE = "references/02-flow-dsl-all-combinations.md";

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-skills-cmd-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  return root;
}

/** A project whose own `@agboss/core` is another release than the CLI's. */
function projectWithCore(version: string): string {
  const root = project();
  const core = join(root, "node_modules/@agboss/core");
  mkdirSync(join(core, "skills/agboss"), { recursive: true });
  writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@agboss/core", version }));
  writeFileSync(join(core, "skills/agboss/SKILL.md"), "---\nname: agboss\n---\n");
  return root;
}

// the sync reads os.homedir() for the shadow check: not the machine's own ~/.claude/skills
beforeAll(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), "agboss-home-"));
  process.env.USERPROFILE = process.env.HOME;
});

interface Versions {
  readonly cliVersion: string;
  readonly coreVersion: string | undefined;
  readonly skills: readonly { name: string; version: string; revision: number }[];
}

describe("#999: agboss --version", () => {
  it("--json: the CLI, the core the project resolves and each skill on disk with its revision", async () => {
    const root = project();
    await agboss(["skills", "sync"], root);

    const call = await agboss(["--version", "--json"], root);

    expect(call.code).toBe(0);
    const result = envelope(call).result as Versions;
    expect(result.cliVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.coreVersion).toBe(result.cliVersion);
    expect(result.skills).toEqual(
      BUNDLE_NAMES.map((name) => ({ name, version: result.coreVersion, revision: 0 })),
    );
    expect(envelope(call).warnings).toEqual([]);
  });

  it("-v prints the versions as text", async () => {
    const call = await agboss(["-v"], project());

    expect(call.code).toBe(0);
    expect(call.stdout).toMatch(/^agboss \d+\.\d+\.\d+.*\n@agboss\/core \d+\.\d+\.\d+/);
  });

  it("outside a project: the CLI's own versions, no skills", async () => {
    const call = await agboss(["--version", "--json"], mkdtempSync(join(tmpdir(), "agboss-none-")));

    expect((envelope(call).result as Versions).skills).toEqual([]);
  });

  it("a core of another release than the CLI: [skills.cli-version-mismatch]", async () => {
    const call = await agboss(["--version", "--json"], projectWithCore("9.9.9"));

    expect((envelope(call).result as Versions).coreVersion).toBe("9.9.9");
    expect(envelope(call).warnings).toEqual([
      expect.stringMatching(
        /^\[skills\.cli-version-mismatch\] @agboss\/cli \S+ and @agboss\/core 9\.9\.9/,
      ),
    ]);
  });

  it("agboss help --json carries the versions beside the commands", async () => {
    const call = await agboss(["help", "--json"], project());

    const result = envelope(call).result as { versions: Versions; commands: { name: string }[] };
    expect(result.versions.cliVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.commands.map((command) => command.name)).toContain("skills");
  });
});

describe("#999: agboss skills sync | status", () => {
  it("sync installs, status then says current and writes nothing", async () => {
    const root = project();

    const sync = await agboss(["skills", "sync", "--json"], root);
    const status = await agboss(["skills", "status", "--json"], root);

    expect(sync.code).toBe(0);
    for (const name of BUNDLE_NAMES)
      expect(existsSync(join(root, ".agents/skills", name, "SKILL.md")), name).toBe(true);
    const result = envelope(status).result as {
      skills: { skills: { name: string; status: string }[] };
      versions: Versions;
    };
    expect(result.skills.skills).toMatchObject(
      BUNDLE_NAMES.map((name) => ({ name, status: "current" })),
    );
    expect(result.versions.skills).toHaveLength(BUNDLE_NAMES.length);
  });

  it("status of a project never synced says what a sync would do and writes nothing", async () => {
    const root = project();

    const status = await agboss(["skills", "status"], root);

    expect(status.code).toBe(0);
    expect(status.stdout).toContain(".agents/skills/agboss: missing — a sync installs ");
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("status of an edited file: [skills.local-edit] named, the file left as it is", async () => {
    const root = project();
    await agboss(["skills", "sync"], root);
    const file = join(root, ".agents/skills/agboss", REFERENCE);
    appendFileSync(file, "\nmine\n");

    const status = await agboss(["skills", "status", "--json"], root);

    expect(envelope(status).warnings).toEqual([
      expect.stringContaining("[skills.local-edit] .agents/skills/agboss/references/02-"),
    ]);
    expect(readFileSync(file, "utf8")).toMatch(/mine\n$/);
  });

  it("status warns [skills.cli-version-mismatch] for a core of another release", async () => {
    const status = await agboss(["skills", "status", "--json"], projectWithCore("9.9.9"));

    expect(envelope(status).warnings).toEqual([
      expect.stringMatching(/^\[skills\.cli-version-mismatch\] /),
    ]);
  });

  it("outside an AGBoss project: exit 2, usage.not-in-project, for sync and for status", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-none-"));
    writeFileSync(join(root, "package.json"), '{ "name": "plain" }');

    for (const sub of ["sync", "status"]) {
      const call = await agboss(["skills", sub, "--json"], root);

      expect(call.code, sub).toBe(2);
      expect(envelope(call), sub).toMatchObject({
        ok: false,
        error: { code: "usage.not-in-project" },
      });
    }
    const text = await agboss(["skills", "sync"], root);
    expect(text.stderr).toContain("not an AGBoss project");
  });

  it("an unknown subcommand is a usage error naming the known ones", async () => {
    const call = await agboss(["skills", "fetch"], project());

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("sync | status");
  });
});
