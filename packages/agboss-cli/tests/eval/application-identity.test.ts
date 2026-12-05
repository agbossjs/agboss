/**
 * #863, #1466: what a suite of a workflow runs on — the application's source closure and the files that closure cannot see, read as
 * the bytes they are. A file that is counted twice, or one that is missed, changes what is signed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalDigest } from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { applicationIdentityOf } from "../../src/eval/application-identity.js";
import type { SourceContext } from "../../src/eval/source-context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const application = asFixture<Class>(
  class Application {
    readonly marker = true;
  },
);
const contextOf = (code: string | undefined, closure = "complete"): SourceContext =>
  asFixture<SourceContext>({ sourceDigestOf: () => code, closureOf: () => closure });

/** A project: `files` (a path from its root → text or bytes), the application at `src/app.ts`. */
function projectOf(files: Readonly<Record<string, string | Buffer>>): {
  root: string;
  applicationFile: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-app-identity-")));
  for (const [path, body] of Object.entries({ "src/app.ts": "", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return { root, applicationFile: join(root, "src/app.ts") };
}

const sha = (body: string | Buffer): string => createHash("sha256").update(body).digest("hex");
const identity = (
  files: Record<string, string | Buffer>,
  code: string | undefined = "closure-digest",
) => {
  const { root, applicationFile } = projectOf(files);
  return applicationIdentityOf(root, applicationFile, application, contextOf(code));
};
/** The digest of the application's code and these data files: path (from the root) → the digest of its bytes. */
const digestOf = (code: string, data: Record<string, string>): string =>
  canonicalDigest({ code, data: Object.entries(data).sort(([a], [b]) => (a < b ? -1 : 1)) });

describe("the identity of the application a workflow suite runs on", () => {
  it("is none where the analyzer holds no digest for the application: nothing is signed over a guess", () => {
    const { root, applicationFile } = projectOf({});

    expect(applicationIdentityOf(root, applicationFile, application, contextOf(undefined))).toEqual(
      {
        digest: undefined,
        isComplete: false,
      },
    );
    expect(
      applicationIdentityOf(root, applicationFile, application, asFixture<SourceContext>({})),
    ).toEqual({ digest: undefined, isComplete: false });
  });

  it("is the digest of the closure and the data files beside the application, by path from the project's root", () => {
    const body = "# a prompt\n";
    const { root, applicationFile } = projectOf({
      "src/prompt.md": body,
      "src/data/cases.json": '{"a":1}',
      "elsewhere/other.md": "not beside the application",
      "root.md": "not below the application",
    });

    const found = applicationIdentityOf(root, applicationFile, application, contextOf("c1"));

    expect(found.digest).toBe(
      digestOf("c1", { "src/data/cases.json": sha('{"a":1}'), "src/prompt.md": sha(body) }),
    );
    expect(identity({})).toEqual({ digest: digestOf("closure-digest", {}), isComplete: true });
  });

  it("changes with the closure and with the bytes of a data file, and with nothing else", () => {
    const base = identity({ "src/a.md": "one" });

    expect(identity({ "src/a.md": "one" }, "other-closure").digest).not.toBe(base.digest);
    expect(identity({ "src/a.md": "two" }).digest).not.toBe(base.digest);
    expect(identity({ "src/b.md": "one" }).digest).not.toBe(base.digest);
    expect(identity({ "src/a.md": "one" }).digest).toBe(base.digest);
  });

  it("reads a text file's line ends as one, and a file with a zero byte as the bytes it is", () => {
    expect(identity({ "src/a.md": "a\r\nb\r\n" }).digest).toBe(
      identity({ "src/a.md": "a\nb\n" }).digest,
    );
    const binary = Buffer.from([1, 2, 0, 13, 10, 3]);
    expect(identity({ "src/a.bin": binary }).digest).toBe(
      digestOf("closure-digest", { "src/a.bin": sha(binary) }),
    );
    expect(identity({ "src/a.bin": Buffer.from([1, 2, 0, 10, 3]) }).digest).not.toBe(
      identity({ "src/a.bin": binary }).digest,
    );
  });

  it("is complete where the closure says so, and not where it may miss code", () => {
    const { root, applicationFile } = projectOf({});

    for (const [closure, isComplete] of [
      ["complete", true],
      ["incomplete", false],
      ["unknown", false],
    ] as const)
      expect(
        applicationIdentityOf(root, applicationFile, application, contextOf("c", closure))
          .isComplete,
        closure,
      ).toBe(isComplete);
  });
});

describe("the files the closure cannot see", () => {
  const dataOf = (files: Record<string, string>): readonly string[] => {
    const found = identity(files);
    const all = Object.keys(files).filter((path) => path !== "src/app.ts");
    // the digest names exactly the files whose digest is in it: find which subset reproduces it
    const sorted = all.sort();
    const subsets = sorted.reduce<string[][]>(
      (acc, path) => [...acc, ...acc.map((one) => [...one, path])],
      [[]],
    );
    const match = subsets.find(
      (subset) =>
        digestOf(
          "closure-digest",
          Object.fromEntries(subset.map((path) => [path, sha(files[path] ?? "")])),
        ) === found.digest,
    );
    if (match === undefined) throw new Error("no subset of the files gives the digest");
    return match;
  };

  it("exclude source code: every extension of TypeScript and JavaScript, declaration files included", () => {
    const code = ["a.ts", "a.mts", "a.cts", "a.tsx", "a.js", "a.mjs", "a.cjs", "a.jsx", "a.d.ts"];
    const files = Object.fromEntries([
      ...code.map((name) => [`src/${name}`, "x"]),
      ["src/a.md", "x"],
    ]);

    expect(dataOf(files)).toEqual(["src/a.md"]);
  });

  it("include what only looks like code: a name that merely contains an extension, and one without a dot", () => {
    const names = ["a.ts.md", "ts", "a.tsq", "a.json", "a.yaml", "a.txt"];

    expect(dataOf(Object.fromEntries(names.map((name) => [`src/${name}`, name])))).toEqual(
      names.map((name) => `src/${name}`).sort(),
    );
  });

  it("include a profile, though it is code: config/<name>.config.<ext> at any depth of a folder, one level", () => {
    const files: Record<string, string> = {
      "src/config/dev.config.ts": "profile",
      "src/config/prod.config.mjs": "profile",
      "src/config/stage.config.cjs": "profile",
      "src/config/test.config.js": "profile",
      "src/config/nested/deep.config.ts": "code",
      "src/xconfig/dev.config.ts": "code",
      "src/config/dev.configs.ts": "code",
      "src/config/dev.config.tsx": "code",
      "src/config/helper.ts": "code",
    };

    expect(dataOf(files)).toEqual([
      "src/config/dev.config.ts",
      "src/config/prod.config.mjs",
      "src/config/stage.config.cjs",
      "src/config/test.config.js",
    ]);
  });

  it("exclude what the project's policy and runtime identity already name, by exact name", () => {
    const own = [
      "tsconfig.json",
      "tsconfig.base.json",
      "tsconfig-build.json",
      "package.json",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "gates.yaml",
      "gates.yml",
    ];
    const notOwn = [
      "my-tsconfig.json",
      "package.json.bak",
      "xpackage.json",
      "package-lock.jsonx",
      "gates.yaml.md",
      "tsconfig.txt",
      "bun.lockb",
    ];
    const files = Object.fromEntries([...own, ...notOwn].map((name) => [`src/${name}`, name]));

    expect(dataOf(files)).toEqual(notOwn.map((name) => `src/${name}`).sort());
  });

  it("skip the folders no source lives in, and every folder that starts with a dot", () => {
    const skipped = ["node_modules", "dist", "build", "coverage", "eval-suites", ".git", ".cache"];
    const files: Record<string, string> = {
      "src/kept/a.md": "kept",
      "src/builds/a.md": "kept: only `build` is skipped",
      "src/distribution/a.md": "kept",
      "src/a/node_modules/x/a.md": "skipped",
      ...Object.fromEntries(skipped.map((name) => [`src/${name}/a.md`, "skipped"])),
    };

    expect(dataOf(files)).toEqual(["src/builds/a.md", "src/distribution/a.md", "src/kept/a.md"]);
  });

  it("keep a file that starts with a dot: only folders are skipped by their dot", () => {
    expect(dataOf({ "src/.env.example": "x", "src/a.md": "y" })).toEqual([
      "src/.env.example",
      "src/a.md",
    ]);
  });

  it("include a profile at the top of the project, where the application is: its path starts with the folder", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-app-identity-top-")));
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "dev.config.ts"), "profile");
    writeFileSync(join(root, "config", "helper.ts"), "code");
    writeFileSync(join(root, "app.ts"), "");

    const found = applicationIdentityOf(root, join(root, "app.ts"), application, contextOf("c"));

    expect(found.digest).toBe(digestOf("c", { "config/dev.config.ts": sha("profile") }));
  });

  it("leave out what is neither a file nor a folder: a link is not followed", () => {
    const { root, applicationFile } = projectOf({ "src/real.md": "real" });
    symlinkSync(join(root, "src", "real.md"), join(root, "src", "link.md"));
    symlinkSync(join(root, "nowhere.md"), join(root, "src", "broken.md"));

    const found = applicationIdentityOf(root, applicationFile, application, contextOf("c"));

    expect(found.digest).toBe(digestOf("c", { "src/real.md": sha("real") }));
  });

  it("name a file by its path with a slash even where its own name holds a backslash", () => {
    const { root, applicationFile } = projectOf({ "src/dir\\file.md": "text" });

    const found = applicationIdentityOf(root, applicationFile, application, contextOf("c"));

    expect(found.digest).toBe(digestOf("c", { "src/dir/file.md": sha("text") }));
  });

  it("list them in the order of their paths as texts, not of the folders as they are walked", () => {
    const { root, applicationFile } = projectOf({ "src/a/x.md": "x", "src/a-b.md": "b" });

    const found = applicationIdentityOf(root, applicationFile, application, contextOf("c"));

    expect(found.digest).toBe(
      canonicalDigest({
        code: "c",
        data: [
          ["src/a-b.md", sha("b")],
          ["src/a/x.md", sha("x")],
        ],
      }),
    );
  });

  it("are listed in order of their path, whatever order the folder is read in", () => {
    const { root, applicationFile } = projectOf({
      "src/z.md": "z",
      "src/a.md": "a",
      "src/m/b.md": "b",
    });

    expect(applicationIdentityOf(root, applicationFile, application, contextOf("c")).digest).toBe(
      canonicalDigest({
        code: "c",
        data: [
          ["src/a.md", sha("a")],
          ["src/m/b.md", sha("b")],
          ["src/z.md", sha("z")],
        ],
      }),
    );
  });
});
