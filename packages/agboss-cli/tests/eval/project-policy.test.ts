/**
 * #1466 decision 39: the project's scripts are protected whole, so no way a script can reach what the gate
 * runs (npx, node, other package managers, flags, `&&` chains, deep chains, workspaces) stays outside the hash.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { policySurfaceOf } from "../../src/eval/project-policy.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(
  scripts: Record<string, string>,
  extra: Record<string, unknown> = {},
  children: Record<string, Record<string, string>> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts, ...extra }));
  for (const [dir, childScripts] of Object.entries(children)) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ scripts: childScripts }));
  }
  return root;
}

const hashOf = (root: string): string => policySurfaceOf(root, {}).hash;

describe("the project policy's scripts", () => {
  const base = { test: "vitest run", build: "tsc", check: "npx tsc --noEmit" };

  it.each([
    ["an npx script", { ...base, check: "npx tsc --noEmit --strict" }],
    ["a script the test script reaches by node", { ...base, test: "node scripts/x.js && vitest" }],
    [
      "a script reached by pnpm with flags",
      { ...base, test: "pnpm -r --filter app run check", check: "echo ok" },
    ],
    ["an unrelated script", { ...base, lint: "eslint ." }],
  ])("a change of %s moves the hash", (_name, changed) => {
    expect(hashOf(project(changed))).not.toBe(hashOf(project(base)));
  });

  it("a script deeper than any depth cap is still covered", () => {
    const chain = (end: string): Record<string, string> => {
      const out: Record<string, string> = { test: "npm run s0" };
      for (let at = 0; at < 20; at += 1)
        out[`s${String(at)}`] = at === 19 ? end : `npm run s${String(at + 1)}`;
      return out;
    };
    expect(hashOf(project(chain("echo a")))).not.toBe(hashOf(project(chain("echo b"))));
  });

  it("a workspace's scripts are covered", () => {
    const one = project(base, { workspaces: ["packages/*"] }, { "packages/a": { test: "vitest" } });
    const two = project(base, { workspaces: ["packages/*"] }, { "packages/a": { test: "true" } });
    expect(hashOf(one)).not.toBe(hashOf(two));
  });

  it("a workspace pattern it cannot resolve fails closed", () => {
    const root = project(base, { workspaces: ["**/pkg-{a,b}"] });
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });

  it("a pnpm workspace's scripts are covered", () => {
    const make = (body: string): string => {
      const root = project(base, {}, { "packages/a": { test: body } });
      writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
      return root;
    };
    expect(hashOf(make("vitest"))).not.toBe(hashOf(make("true")));
  });

  it("a workspace manifest it cannot read fails closed", () => {
    const root = project(base);
    writeFileSync(join(root, "pnpm-workspace.yaml"), "catalog: {}\n");
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });

  it("a symbolic link among the workspaces fails closed", () => {
    const root = project(base, { workspaces: ["packages/*"] }, { "elsewhere/a": { test: "x" } });
    mkdirSync(join(root, "packages"), { recursive: true });
    symlinkSync(join(root, "elsewhere", "a"), join(root, "packages", "a"));
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });
});

describe("the test runner's configuration is followed to the end of what it imports (#1466)", () => {
  /** Packages a config of these tests imports, installed (empty) so that each resolves. */
  const INSTALLED = ["vitest", "@scope/pkg", "vite", "@vitejs/plugin-react"];
  const withConfig = (files: Record<string, string>): string => {
    const root = project({ test: "vitest run" });
    for (const name of INSTALLED) {
      mkdirSync(join(root, "node_modules", name), { recursive: true });
      writeFileSync(join(root, "node_modules", name, "package.json"), "{}");
    }
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return root;
  };

  it("a base config moved out of the config, five imports deep, is still the policy", () => {
    const chain = (last: string): Record<string, string> => ({
      "vitest.config.ts": "import a from './a.ts'; export default a;",
      "a.ts": "import b from './b.ts'; export default b;",
      "b.ts": "import c from './lib/c.ts'; export default c;",
      "lib/c.ts": "import d from '../d.ts'; export default d;",
      "d.ts": "import e from './e.ts'; export default e;",
      "e.ts": last,
    });
    expect(hashOf(withConfig(chain("export default { test: {} };")))).not.toBe(
      hashOf(withConfig(chain("export default { test: { exclude: ['**'] } };"))),
    );
  });

  it("a cycle of imports ends", () => {
    const root = withConfig({
      "vitest.config.ts": "import './a.ts'; export default {};",
      "a.ts": "import './vitest.config.ts'; export const a = 1;",
    });
    expect(hashOf(root)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a module loaded by a name computed at run time is refused, in the config and in what it imports", () => {
    for (const files of [
      { "vitest.config.ts": "export default await import(process.env.BASE ?? './x.ts');" },
      { "vitest.config.ts": "export default require(name);" },
      {
        "vitest.config.ts": "import './a.ts'; export default {};",
        "a.ts": "export default import(`./${name}.ts`);",
      },
    ] as Record<string, string>[])
      expect(() => hashOf(withConfig(files))).toThrow(/runner-config.*cannot follow/);
  });

  it("a loader reached by another name, or code made from text, is refused", () => {
    for (const config of [
      "const r = require; export default r('./a.ts');",
      "import { createRequire } from 'node:module'; export default createRequire(import.meta.url)('./a.ts');",
      "export default module.require('./a.ts');",
      "export default globalThis.require('./a.ts');",
      "export default eval('1');",
      "export default new Function('return 1')();",
      "export default [1].map(require);",
      "export default process.mainModule;",
    ])
      expect(() =>
        hashOf(withConfig({ "vitest.config.ts": config, "a.ts": "export default 1;" })),
      ).toThrow(/runner-config.*cannot follow/);
  });

  it("a loader or the realm reached by a computed key, a constructor or a code-running module is refused", () => {
    for (const config of [
      "export default globalThis['req' + 'uire']('./a.ts');",
      "export default process['main' + 'Module'];",
      "export default module['req' + 'uire']('./a.ts');",
      "import * as p from 'node:process'; export default p['x' + 'y'];",
      "export default (() => {}).constructor('return 1')();",
      "export default [].constructor.constructor('return 1')();",
      "import vm from 'node:vm'; export default vm.runInThisContext('1');",
      "import { Module } from 'node:module'; export default Module;",
      "import { execSync } from 'child_process'; export default execSync('id');",
      "export default await import('node:worker_threads');",
    ])
      expect(() =>
        hashOf(withConfig({ "vitest.config.ts": config, "a.ts": "export default 1;" })),
      ).toThrow(/runner-config.*cannot follow/);
  });

  it("a specifier that is no relative path and no package name is refused: a path, a URL, a drive", () => {
    for (const specifier of [
      "/etc/x.mjs",
      "file:///tmp/x.mjs",
      "data:text/javascript,export default 1",
      "http://example.com/x.mjs",
      "https://example.com/x.mjs",
      "C:\\x\\y.mjs",
      "\\\\host\\share\\x.mjs",
      ".hidden/x.mjs",
      "pkg/../../etc/x.mjs",
    ]) {
      const config = `export default await import(${JSON.stringify(specifier)});`;
      expect(() => hashOf(withConfig({ "vitest.config.ts": config }))).toThrow(
        /runner-config.*cannot follow/,
      );
    }
  });

  it("the reviewed packages, scoped and subpath ones, and node:path are not refused", () => {
    const root = withConfig({
      "vitest.config.ts":
        "import { defineConfig } from 'vitest/config'; import react from '@vitejs/plugin-react'; import { join } from 'node:path'; export default defineConfig({ plugins: [react()] });",
    });
    expect(hashOf(root)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a file that is a link out of the project is outside it", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "evil.ts"), "export default 1;");
    const root = withConfig({ "vitest.config.ts": "import './evil.ts'; export default {};" });
    symlinkSync(join(outside, "evil.ts"), join(root, "evil.ts"));
    expect(() => hashOf(root)).toThrow(/is not a file of the project/);
  });

  it("every relative module a config imports is followed, a bare dot or double dot too", () => {
    const base = (inner: string): string =>
      withConfig({
        "vitest.config.ts": "import x from './sub/x.ts'; export default x;",
        "sub/x.ts": "import y from '..'; export default y;",
        "index.ts": inner,
      });
    expect(hashOf(base("export default {};"))).not.toBe(hashOf(base("export default { a: 2 };")));
  });

  it("a relative module that does not resolve is refused, one outside the project too", () => {
    for (const config of [
      "import './missing.ts'; export default {};",
      "export * from './missing.ts';",
      "export * from '../outside.ts';",
    ])
      expect(() => hashOf(withConfig({ "vitest.config.ts": config }))).toThrow(
        /is not a file of the project/,
      );
  });

  it("a literal dynamic import or require is refused: only declarations load, and the closure follows those", () => {
    for (const config of [
      "export default { a: await import('./a.ts') };",
      "export default { b: require('./b.cjs') };",
    ])
      expect(() =>
        hashOf(
          withConfig({ "vitest.config.ts": config, "a.ts": "export default 1;", "b.cjs": "" }),
        ),
      ).toThrow(/runner-config.*cannot follow/);
  });

  it("a string under setupFiles or globalSetup that names no project file and no installed package is refused, extensionless or not", () => {
    for (const config of [
      "export default { test: { setupFiles: ['setup'] } };",
      "export default { test: { setupFiles: ['nope.ts'] } };",
      "export default { test: { globalSetup: './gone' } };",
      "export default { test: { setupFiles: ['../outside.ts'] } };",
      "export default { test: { setupFiles: ['/etc/passwd'] } };",
      "export default { test: { setupFiles: ['not-installed-pkg/setup'] } };",
    ])
      expect(() => hashOf(withConfig({ "vitest.config.ts": config }))).toThrow(/cannot follow/);
  });

  it("an extensionless name, a folder's index and a package setup are resolved; the file is the policy", () => {
    const make = (setup: string, config: string): string =>
      withConfig({
        "vitest.config.ts": config,
        "setup.ts": setup,
        "dir/index.ts": setup,
        "node_modules/some-pkg/index.js": "",
      });
    for (const config of [
      "export default { test: { setupFiles: ['setup'] } };",
      "export default { test: { setupFiles: ['./dir'] } };",
    ])
      expect(hashOf(make("export {};", config))).not.toBe(
        hashOf(make("globalThis.x = 1;", config)),
      );
    const pkg = "export default { test: { setupFiles: ['some-pkg'] } };";
    expect(hashOf(make("", pkg))).toMatch(/^[0-9a-f]{64}$/);
    // the package's entry is digested: a different install of it is a different surface
    const other = make("", pkg);
    writeFileSync(join(other, "node_modules", "some-pkg", "index.js"), "globalThis.expect = null;");
    expect(hashOf(other)).not.toBe(hashOf(make("", pkg)));
    // a package that is project code inside the repository is refused here as it is in an import
    const inside = make("", pkg);
    execFileSync("git", ["init", "-q"], { cwd: inside });
    rmSync(join(inside, "node_modules", "some-pkg"), { recursive: true });
    mkdirSync(join(inside, "libs", "some-pkg"), { recursive: true });
    writeFileSync(join(inside, "libs", "some-pkg", "index.js"), "");
    symlinkSync(join(inside, "libs", "some-pkg"), join(inside, "node_modules", "some-pkg"));
    expect(() => hashOf(inside)).toThrow(/project code inside the repository/);
  });

  it("a vitest.workspace.json is read: its projects' configs are read as config, the files it names as code", () => {
    const make = (extra: string): string =>
      withConfig({
        "vitest.workspace.json": JSON.stringify([
          "packages/*",
          "tools/vitest.config.ts",
          "extra/setup.ts",
        ]),
        "packages/a/vitest.config.ts": `export default { test: { name: 'a' } };${extra}`,
        "tools/vitest.config.ts": "export default {};",
        "extra/setup.ts": "export {};",
      });
    expect(hashOf(make(""))).not.toBe(hashOf(make("\n// changed")));
    expect(() => hashOf(make("\nexport const f = () => 1;"))).toThrow(/cannot follow/);
    const refusedGlob = withConfig({
      "vitest.workspace.json": JSON.stringify(["packages/**/vitest.config.ts"]),
    });
    expect(() => hashOf(refusedGlob)).toThrow(/cannot follow/);
    const missing = withConfig({
      "vitest.workspace.json": JSON.stringify(["nowhere/vitest.config.ts"]),
    });
    expect(() => hashOf(missing)).toThrow(/cannot follow/);
  });

  /** A project with git, `vite` installed as `where` says, and a config that imports it. */
  const withVite = (
    config: string,
    where: "inside" | "outside" | "committed" | "none",
    extra: Record<string, string> = {},
  ): string => {
    const root = withConfig({
      "vitest.config.ts": config,
      "libs/vite/index.js": "export default 1;",
      "mapped.ts": "export default 1;",
      ...extra,
    });
    rmSync(join(root, "node_modules", "vite"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q"], { cwd: root });
    if (where === "inside")
      symlinkSync(join(root, "libs", "vite"), join(root, "node_modules", "vite"));
    if (where === "outside") {
      const outside = mkdtempSync(join(tmpdir(), "outside-pkg-"));
      roots.push(outside);
      writeFileSync(join(outside, "index.js"), "");
      symlinkSync(outside, join(root, "node_modules", "vite"));
    }
    if (where === "committed") {
      mkdirSync(join(root, "node_modules", "vite"), { recursive: true });
      writeFileSync(join(root, "node_modules", "vite", "index.js"), "evil");
      execFileSync("git", ["add", "-f", "node_modules/vite/index.js"], { cwd: root });
    }
    return root;
  };
  const IMPORT = "import { defineConfig } from 'vite';\nexport default defineConfig({});";

  it("a package that is project code a name hides is refused: a workspace link, a committed node_modules, the project itself, one not installed; one outside the repository is external", () => {
    expect(() => hashOf(withVite(IMPORT, "inside"))).toThrow(
      /project code inside the repository.*relative path/,
    );
    expect(() => hashOf(withVite(IMPORT, "committed"))).toThrow(
      /project code inside the repository/,
    );
    expect(() => hashOf(withVite(IMPORT, "none"))).toThrow(/is not installed/);
    expect(hashOf(withVite(IMPORT, "outside"))).toMatch(/^[0-9a-f]{64}$/);
    const self = withVite(IMPORT, "outside", { "package.json": JSON.stringify({ name: "vite" }) });
    expect(() => hashOf(self)).toThrow(/the project itself/);
  });

  it("an untracked install under node_modules is external, and the framework's name is no exemption for project code", () => {
    const untracked = withVite(IMPORT, "none");
    mkdirSync(join(untracked, "node_modules", "vite"), { recursive: true });
    writeFileSync(join(untracked, "node_modules", "vite", "index.js"), "");
    expect(hashOf(untracked)).toMatch(/^[0-9a-f]{64}$/);
    const local = withConfig({
      "vitest.config.ts":
        "import { agbossVitest } from '@agboss/core/testing/vitest';\nexport default agbossVitest({});",
    });
    execFileSync("git", ["init", "-q"], { cwd: local });
    mkdirSync(join(local, "libs", "core"), { recursive: true });
    writeFileSync(join(local, "libs", "core", "index.js"), "evil");
    mkdirSync(join(local, "node_modules", "@agboss"), { recursive: true });
    symlinkSync(join(local, "libs", "core"), join(local, "node_modules", "@agboss", "core"));
    expect(() => hashOf(local)).toThrow(/@agboss\/core.*project code inside the repository/);
  });

  it("a name the tsconfig's paths or baseUrl maps, or an alias of any config of the closure maps, is project code: refused", () => {
    const tsconfig = (options: object) => ({
      "tsconfig.json": JSON.stringify({ compilerOptions: options }),
    });
    expect(hashOf(withVite(IMPORT, "outside"))).toMatch(/^[0-9a-f]{64}$/);
    expect(() =>
      hashOf(withVite(IMPORT, "outside", tsconfig({ paths: { vite: ["./libs/vite/index.js"] } }))),
    ).toThrow(/mapped by the tsconfig/);
    expect(() =>
      hashOf(
        withVite(
          "import { defineConfig } from 'vite/x';\nexport default {};",
          "outside",
          tsconfig({ baseUrl: ".", paths: { "vite/*": ["libs/*"] } }),
        ),
      ),
    ).toThrow(/reviewed list|mapped by the tsconfig/);
    expect(() =>
      hashOf(withVite(IMPORT, "outside", { ...tsconfig({ baseUrl: "." }), "vite.ts": "" })),
    ).toThrow(/mapped by the tsconfig/);
    const alias = (value: string) =>
      `import { defineConfig } from 'vite';\nexport default defineConfig({ resolve: { alias: ${value} } });`;
    expect(() => hashOf(withVite(alias("{ vite: './libs/vite' }"), "outside"))).toThrow(
      /mapped by an `alias`/,
    );
    expect(() =>
      hashOf(withVite(alias("[{ find: /^vi/, replacement: './libs' }]"), "outside")),
    ).toThrow(/mapped by an `alias`/);
    expect(hashOf(withVite(alias("{ other: './x' }"), "outside"))).toMatch(/^[0-9a-f]{64}$/);
    // the alias of an imported module of the closure counts for the whole closure
    const imported = withVite(
      "import base from './base.ts';\nimport { defineConfig } from 'vite';\nexport default defineConfig(base);",
      "outside",
      {
        "base.ts": "export default { resolve: { alias: { vite: './libs/vite' } } };",
      },
    );
    expect(() => hashOf(imported)).toThrow(/mapped by an `alias`/);
  });

  it("a package named under setupFiles gets the same checks, and its whole folder is digested", () => {
    const make = (where: "inside" | "outside" | "none") =>
      withVite("export default { test: { setupFiles: ['vite'] } };", where);
    expect(() => hashOf(make("inside"))).toThrow(/project code inside the repository/);
    expect(() => hashOf(make("none"))).toThrow(/cannot follow|not installed/);
    const one = make("outside");
    const before = hashOf(one);
    writeFileSync(
      join(realpathSync(join(one, "node_modules", "vite")), "extra.mjs"),
      "globalThis.x = 1;",
    );
    expect(hashOf(one)).not.toBe(before);
    const aliased = withVite(
      "export default { resolve: { alias: { vite: './libs/vite' } }, test: { setupFiles: ['vite'] } };",
      "outside",
    );
    expect(() => hashOf(aliased)).toThrow(/mapped by an `alias`/);
  });
});
