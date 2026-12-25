/**
 * #1930 (AC3) — `repo/no-unguarded-cause-walk` (`scripts/eslint-cause-walk.mjs`, loaded by
 * `scripts/eslint-agboss-plugin.mjs`): ESLint's syntax-tree rule rejects loops and direct
 * recursions that walk `.cause` or `.errors` outside `packages/agboss/src/core/error-causes.ts`.
 */
import { Linter, type Rule } from "eslint";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repo = new URL("../../../../", import.meta.url).pathname;

interface CauseRuleModule {
  readonly noUnguardedCauseWalk: Rule.RuleModule;
}
interface PluginModule {
  readonly causeWalkRules: { readonly ignores: readonly string[] };
}

const { noUnguardedCauseWalk } = (await import(
  join(repo, "scripts/eslint-cause-walk.mjs")
)) as CauseRuleModule;
const { causeWalkRules } = (await import(
  join(repo, "scripts/eslint-agboss-plugin.mjs")
)) as PluginModule;

const linter = new Linter({ configType: "flat" });
const config = [
  {
    files: ["**/*.js"],
    plugins: { repo: { rules: { "no-unguarded-cause-walk": noUnguardedCauseWalk } } },
    rules: { "repo/no-unguarded-cause-walk": "error" as const },
  },
];

const lint = (code: string) => linter.verify(code, config, "sample.js");

describe("#1930 AC3: repo/no-unguarded-cause-walk", () => {
  it.each([
    ["for loop on .cause", "for (let c = e; c instanceof Error; c = c.cause) {}"],
    [
      "while queue push on .cause",
      "while (left.length > 0) { const at = left.pop(); left.push(at.cause); }",
    ],
    ["destructuring cause in loop", "for (const at of list) { const { cause } = at; use(cause); }"],
    ["Reflect.get cause in loop", 'for (const at of list) { use(Reflect.get(at, "cause")); }'],
    ["bracket cause in loop", 'while (cur) { cur = cur["cause"]; }'],
    ["optional chaining cause in loop", "while (cur) { cur = cur?.cause; }"],
    ["recursive function on .cause", "function walk(e) { return walk(e.cause); }"],
    ["recursive arrow on .cause", "const walk = (e) => walk(e.cause);"],
    ["recursive generator on .cause", "function* walk(e) { yield e; yield* walk(e.cause); }"],
    [
      "recursive constructor on .cause",
      "class R { constructor(r) { this.cause = r.cause ? new R(r.cause) : undefined; } }",
    ],
    ["recursive errors.every", "function check(e) { return e.errors.every(check); }"],
    ["errors pushed in loop", "while (q.length > 0) { const at = q.pop(); q.push(...at.errors); }"],
    ["Reflect.get errors in loop", 'for (const at of list) { use(Reflect.get(at, "errors")); }'],
    ["for..of over .errors", "for (const err of outer.errors) { use(err); }"],
  ])("flags %s", (_label, code) => {
    expect(lint(code).length).toBeGreaterThan(0);
  });

  it("allows code using the helper, nested callback single-hop throws, comments, and strings", () => {
    expect(lint("for (const e of errorChainOf(err)) { use(e.name); }")).toEqual([]);
    expect(lint('const url = "https://example.com"; // while (x) x = x.cause;')).toEqual([]);
    expect(lint("for (;;) { run().catch((e) => { throw e.cause; }); }")).toEqual([]);
  });

  it("ignores only the helper file itself, with no whole-file exemption for openapi-credentials.ts", () => {
    expect(causeWalkRules.ignores).toEqual(["packages/agboss/src/core/error-causes.ts"]);
  });
});
