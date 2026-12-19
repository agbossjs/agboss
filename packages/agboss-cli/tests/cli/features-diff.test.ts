/**
 * #1703 AC2: `agboss features diff <ref> [--json]` lists the decision features added, removed and changed
 * against a git ref, read from the source as data. A moved group or tag is no change; a renamed id is one
 * removed and one added; a set that is not literal data fails with exit 3.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const HEAD = 'import { defineFeatures, Decision } from "@agboss/core";\n';

const tone = (extra = ""): string =>
  `${HEAD}export const tone = defineFeatures({
  group: "tone",
  features: {
    angry: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    ${extra}
  },
});
`;

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "ignore",
  });
};

/** A repository holding `files` at its first commit. */
function repoOf(files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-1703-")));
  git(root, "init", "-q", "-b", "main");
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return root;
}

const write = (root: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};

interface Diff {
  readonly ref: string;
  readonly added: string[];
  readonly removed: string[];
  readonly changed: string[];
  readonly unchanged: number;
}

const diffOf = async (root: string, ref = "HEAD") => {
  const call = await agboss(["features", "diff", ref, "--json"], root);
  return { call, result: call.code === 0 ? (envelope(call).result as Diff) : undefined };
};

describe("#1703 AC2: agboss features diff <ref>", () => {
  let root = "";
  afterEach(() => {
    root = "";
  });

  it("AC2: no change is an empty diff", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });

    const { result } = await diffOf(root);

    expect(result).toMatchObject({
      ref: "HEAD",
      added: [],
      removed: [],
      changed: [],
      unchanged: 2,
    });
  });

  it("AC2: added, removed and changed features, with a rename as removed and added", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });
    write(root, {
      "src/tone.features.ts": `${HEAD}export const tone = defineFeatures({
  group: "tone",
  features: {
    furious: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: "a fault" }),
    refund: Decision.boolean("Does it ask a refund?"),
  },
});
`,
    });

    const { result } = await diffOf(root);

    expect(result).toMatchObject({
      added: ["furious", "refund"],
      removed: ["angry"],
      changed: ["topic"],
      unchanged: 0,
    });
  });

  it("AC2: a moved group, other tags and a reorder change nothing", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });
    write(root, {
      "src/tone.features.ts": `${HEAD}export const tone = defineFeatures({
  group: "elsewhere", tags: ["new"],
  features: {
    topic: Decision.choice("What is it about?", { tech: null, billing: "money" }),
    angry: Decision.boolean("Is the customer angry?"),
  },
});
`,
    });

    const { result } = await diffOf(root);

    expect(result).toMatchObject({ added: [], removed: [], changed: [], unchanged: 2 });
  });

  it("AC2: a catalog split across files, a file added or deleted since the ref", async () => {
    root = repoOf({
      "src/a.features.ts": `${HEAD}export const a = defineFeatures({ features: { one: Decision.boolean("1?") } });\n`,
      "src/b.features.ts": `${HEAD}export const b = defineFeatures({ features: { two: Decision.boolean("2?") } });\n`,
    });
    write(root, {
      "src/c.features.ts": `${HEAD}export const c = defineFeatures({ features: { three: Decision.boolean("3?") } });\n`,
    });
    git(root, "rm", "-q", "-f", "src/b.features.ts");

    const { result } = await diffOf(root);

    expect(result).toMatchObject({ added: ["three"], removed: ["two"], changed: [], unchanged: 1 });
  });

  it("AC2: the text shows + - ~ with the file", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });
    write(root, { "src/tone.features.ts": tone('extra: Decision.boolean("Extra?"),') });

    const call = await agboss(["features", "diff", "HEAD"], root);

    expect(call.code, call.stderr).toBe(0);
    expect(call.stdout).toContain("+ extra  (src/tone.features.ts:");
    expect(call.stdout).toContain("HEAD: 1 added, 0 removed, 0 changed, 2 unchanged");
  });

  it("AC2: a ref git does not know is features.unknown-ref, exit 2", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });

    const call = await agboss(["features", "diff", "nope", "--json"], root);

    expect(call.code).toBe(2);
    expect(call.stdout + call.stderr).toContain("features.unknown-ref");
  });

  it("AC2: no ref is a usage error", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });

    const call = await agboss(["features", "diff"], root);

    expect(call.code).toBe(2);
  });

  it("AC1: a set that is not literal data fails with exit 3 and its place", async () => {
    root = repoOf({ "src/tone.features.ts": tone() });
    write(root, { "src/tone.features.ts": tone('env: Decision.boolean(process.env.Q ?? "?"),') });

    const call = await agboss(["features", "diff", "HEAD", "--json"], root);

    expect(call.code).toBe(3);
    expect(call.stdout + call.stderr).toContain("feature-set.not-literal");
    expect(call.stdout + call.stderr).toContain("src/tone.features.ts");
  });

  it("AC2: a repository with no feature set has an empty diff", async () => {
    root = repoOf({ "src/readme.ts": "export const x = 1;\n" });

    const { result } = await diffOf(root);

    expect(result).toMatchObject({ added: [], removed: [], changed: [], unchanged: 0 });
  });
});
