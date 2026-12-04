import { describe, expect, it } from "vitest";
import { refuseUnallowed } from "../../src/eval/runner-config-allow.js";

const FILE = "/project/vitest.config.ts";
const refused = (config: string): string => {
  try {
    refuseUnallowed(FILE, config);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("a runner config holds only what the allowlist names (#1466)", () => {
  it("admits imports, literals, consts of them, and calls of imported functions", () => {
    const reads = refuseUnallowed(
      FILE,
      `import { defineConfig, mergeConfig } from 'vitest/config';
       import react from '@vitejs/plugin-react';
       import { defineConfig as dc } from 'vite';
       import base from './base.config.ts';
       import { join } from 'node:path';
       export * from './more.ts';
       const test = { setupFiles: ['setup.ts', \`./other.ts\`], include: ['src/**/*.test.ts'], retry: -1 };
       const plugins = [react(), dc({})];
       export default mergeConfig(base, defineConfig({ test: { ...test, alias: { a: './src' } }, plugins }));`,
    );
    expect(reads.imports).toEqual(["./base.config.ts", "./more.ts"]);
    expect(reads.strings).toEqual(
      expect.arrayContaining(["setup.ts", "./other.ts", "src/**/*.test.ts"]),
    );
  });

  it("refuses what runs or builds code: functions, classes, new, await, templates with holes, concatenation", () => {
    for (const config of [
      "export default (() => ({}))();",
      "export default { a() { return 1; } };",
      "export default { get a() { return 1; } };",
      "export default new Map();",
      "export default await 1;",
      "export default `${1}`;",
      "export default { a: 'x' + 'y' };",
      "export default { a: 1 ? 2 : 3 };",
      "export default { a: typeof 1 };",
      "class A {}\nexport default A;",
      "function f() {}\nexport default f;",
      "let a = 1;\nexport default a;",
      "const { a } = { a: 1 };\nexport default a;",
      "import.meta.x;\nexport default {};",
      "export default import.meta.url;",
      "export = {};",
      "module.exports = {};",
      "if (1) {}\nexport default {};",
      "export default { [1 + 1]: 1 };",
      "export default { a: defineConfig?.({}) };",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config.*cannot follow/);
  });

  it("refuses the realm and what leads to it: globals, aliases, process, Reflect, Proxy, require", () => {
    for (const config of [
      "export default globalThis;",
      "const g = globalThis;\nexport default g;",
      "const p = process;\nexport default p;",
      "export default process.getBuiltinModule('fs');",
      "export default process.dlopen({}, 'x');",
      "export default process.binding('fs');",
      "export default Reflect.get(globalThis, 'x');",
      "export default new Proxy({}, {});",
      "export default Function('return 1')();",
      "export default eval('1');",
      "export default require('./a.ts');",
      "export default await import('./a.ts');",
      "export default __dirname;",
      "export default __filename;",
      "export default Symbol.iterator;",
      "export default Object.keys({});",
      "export default JSON.parse('{}');",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
  });

  it("refuses element access that is not a literal key of an object the file declares, and any road to Function or a prototype", () => {
    for (const config of [
      "const o = { a: 1 };\nconst k = 'a';\nexport default o[k];",
      "const o = { a: 1 };\nexport default o['a' + ''];",
      "import x from 'pkg';\nexport default x['a'];",
      "const o = { a: 1 };\nexport default o['constructor'];",
      "const o = { a: 1 };\nexport default o['__proto__'];",
      "const o = { a: 1 };\nexport default o.constructor;",
      "const o = { a: 1 };\nexport default o.prototype;",
      "import x from 'pkg';\nexport default x.constructor('return 1')();",
      "import x from 'pkg';\nexport default x['constructor'];",
      "export default [].constructor;",
      "export default ''.constructor.constructor('return 1')();",
      "export default { a: 1 }['a'];",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
  });

  it("refuses a call that is not of an imported function, and a builtin's binding used in an expression", () => {
    for (const config of [
      "const o = { a: 1 };\nexport default o();",
      "const f = { a: 1 };\nexport default f.a();",
      "import path from 'node:path';\nexport default path.join('a', 'b');",
      "import { fileURLToPath } from 'node:url';\nexport default fileURLToPath('file:///x');",
      "import path from 'node:path';\nexport default { a: path.constructor };",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
  });

  it("refuses every module that is not a relative file, a package, node:path or node:url: builtins by any name", () => {
    for (const specifier of [
      "fs",
      "node:fs",
      "os",
      "net",
      "http",
      "https",
      "dns",
      "tls",
      "crypto",
      "zlib",
      "stream",
      "readline",
      "process",
      "node:process",
      "module",
      "node:module",
      "vm",
      "child_process",
      "node:child_process",
      "worker_threads",
      "fs/promises",
      "node:fs/promises",
      "node:test",
      "node:sea",
      "node:sqlite",
      "v8",
      "inspector",
      "cluster",
      "/etc/x.mjs",
      "file:///tmp/x.mjs",
      "data:text/javascript,1",
      "http://example.com/x.mjs",
      "C:\\x.mjs",
      ".hidden/x",
      "pkg/../../etc/x",
    ])
      expect(
        refused(`import x from ${JSON.stringify(specifier)};\nexport default x;`),
        specifier,
      ).toMatch(/not allowed in a runner config/);
    expect(refused("import x from 'pkg/' + 'sub';\nexport default x;")).not.toBe("");
    expect(refused("export * from `./a${1}`;")).not.toBe("");
  });

  it("calls only functions a package exports, named plainly: no call of a result, a member, a local, a relative file's function, a namespace's", () => {
    for (const config of [
      "import { f } from 'pkg';\nexport default f()();",
      "import f from 'pkg';\nexport default f.g();",
      "import * as ns from 'pkg';\nexport default ns.make();",
      "import { f } from './local.ts';\nexport default f();",
      "import f from 'pkg';\nconst g = f;\nexport default g();",
      "import f from 'pkg';\nexport default f?.();",
      "import f from 'pkg';\nexport default [f][0]();",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
    expect(refused("import f, { g } from 'pkg';\nexport default [f(), g({ a: f() })];")).not.toBe(
      "",
    );
  });

  it("calls only the config helpers of vitest/vite and the reviewed plugin factories, from where they belong", () => {
    for (const config of [
      "import { defineConfig, mergeConfig } from 'vitest/config';\nexport default mergeConfig(defineConfig({}), defineConfig({}));",
      "import { defineProject, defineWorkspace } from 'vitest/config';\nexport default defineWorkspace([defineProject({})]);",
      "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport tsconfigPaths from 'vite-tsconfig-paths';\nexport default defineConfig({ plugins: [react(), tsconfigPaths()] });",
      "import { agbossVitest } from '@agboss/core/testing/vitest';\nexport default agbossVitest({});",
    ])
      expect(refused(config), config).toBe("");
    for (const config of [
      "import { defineConfig } from 'some-pkg';\nexport default defineConfig({});",
      "import { defineConfig } from './mine.ts';\nexport default defineConfig({});",
      "import { react } from 'vite';\nexport default react();",
      "import { loadEnv } from 'vite';\nexport default loadEnv('a', 'b');",
      "import { createServer } from 'vite';\nexport default createServer();",
      "import react from 'some-plugin';\nexport default react();",
      "import { defineConfig as d } from 'some-pkg';\nexport default d({});",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
  });

  it("holds a list of files under a file key written out: a name, a call or a member there is refused", () => {
    for (const config of [
      "const files = ['setup.ts'];\nexport default { test: { setupFiles: files } };",
      "import f from 'pkg';\nexport default { test: { globalSetup: f() } };",
      "import x from 'pkg';\nexport default { test: { setupFiles: [x.setup] } };",
      "export default { test: { workspace: [...[]] , setupFiles: [process.argv] } };",
    ])
      expect(refused(config), config).toMatch(/not allowed in a runner config/);
    const reads = refuseUnallowed(
      FILE,
      "export default { test: { name: 'x', setupFiles: ['a.ts'], projects: ['packages/*'], include: ['b'] } };",
    );
    expect(reads.named).toEqual([
      { key: "setupFiles", text: "a.ts" },
      { key: "projects", text: "packages/*" },
    ]);
  });

  it("loads no package that is not on the reviewed list, whatever the clause: import {}, unused names, export-from, a side-effect import, a name of Object.prototype", () => {
    for (const config of [
      "import 'some-pkg';\nexport default {};",
      "import {} from 'some-pkg';\nexport default {};",
      "import x from 'some-pkg';\nexport default {};",
      "import * as x from 'some-pkg';\nexport default {};",
      "export * from 'some-pkg';\nexport default {};",
      "export { a } from 'some-pkg';\nexport default {};",
      "import 'constructor';\nexport default {};",
      "import x from 'toString';\nexport default {};",
      "import x from '__proto__';\nexport default {};",
      "import x from 'hasOwnProperty';\nexport default {};",
    ])
      expect(refused(config), config).toMatch(/reviewed list/);
    expect(refused("import 'vite';\nexport default {};")).toBe("");
  });

  it("reads an alias whole or refuses it: a spread, a computed key, a value that is not a literal, a name, a replacement that is not a string, an unknown property", () => {
    const alias = (value: string): string => `export default { resolve: { alias: ${value} } };`;
    for (const value of [
      "{ ...other }",
      "{ ['a' + 'b']: './x' }",
      "{ a: path }",
      "{ a() {} }",
      "{ a }",
      "base",
      "[...list]",
      "['a']",
      "[{ replacement: './x' }]",
      "[{ find: base, replacement: './x' }]",
      "[{ find: 'a', replacement: base }]",
      "[{ find: 'a', replacement: './x', customResolver: f }]",
    ])
      expect(refused(alias(value)), value).toMatch(/alias/);
    for (const value of [
      "{ a: './x', 'b/c': './y' }",
      "[{ find: 'a', replacement: './x' }, { find: /^b/, replacement: './y' }]",
    ])
      expect(refused(alias(value)), value).toBe("");
    expect(refuseUnallowed(FILE, alias("{ a: './x' }")).aliases).toEqual(["a"]);
    expect(refuseUnallowed(FILE, alias("[{ find: /^b/i, replacement: './y' }]")).aliases).toEqual([
      "/^b/i",
    ]);
  });
});
