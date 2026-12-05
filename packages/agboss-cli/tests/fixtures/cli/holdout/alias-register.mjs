import { register } from "node:module";
import { URL } from "node:url";

// The tests' own aliases (vitest.config.ts) for a child process run from source: `@agboss/core` and `@agboss/fixtures` are the
// framework's source, the same modules the fixtures import by relative paths — one copy of the core in the process. The hooks are
// a module of their own, given as text, because Node runs them in another thread.
const HOOKS = `
let core;
let fixtures;
export function initialize(data) {
  core = data.core;
  fixtures = data.fixtures;
}
const mapped = (specifier) => {
  if (specifier === "@agboss/core") return new URL("index.ts", core).href;
  if (specifier === "@agboss/core/internal") return new URL("internal.ts", core).href;
  const entry = /^@agboss\\/core\\/([\\w-]+)$/u.exec(specifier);
  if (entry) return new URL(entry[1] + "/index.ts", core).href;
  const fixture = /^@agboss\\/fixtures\\/(.*)$/u.exec(specifier);
  if (fixture) return new URL(fixture[1].replace(/\\.js$/u, ".ts"), fixtures).href;
  return undefined;
};
export async function resolve(specifier, context, next) {
  const url = mapped(specifier);
  return url === undefined ? next(specifier, context) : next(url, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(HOOKS)}`, {
  parentURL: import.meta.url,
  data: {
    core: new URL("../../../../../agboss/src/", import.meta.url).href,
    fixtures: new URL("../../../../../agboss/tests/flow/fixtures/", import.meta.url).href,
  },
});
