import { existsSync } from "node:fs";
import { join } from "node:path/posix";
import { read } from "./project-files.js";
import type { FileToWrite } from "./write.js";

/** The variables a generated client reads, in the project's own files: its tests' stand-ins and `.env.example`. */

/**
 * The API's secrets the project's tests run on: a secret comes from the process only (never a profile's
 * override), so `vitest.config.ts` sets a stand-in for each — the real ones are never in a file.
 */
export function withTestSecrets(root: string, variables: readonly string[]): FileToWrite[] {
  if (variables.length === 0 || !existsSync(join(root, "vitest.config.ts"))) return [];
  const file = read(root, "vitest.config.ts");
  const missing = variables.filter((v) => !new RegExp(`\\b${v}\\s*:`).test(file.content));
  if (missing.length === 0) return [];
  const lines = missing.map((v) => `      ${v}: "test-only-secret",\n`).join("");
  const content = /\benv\s*:\s*\{\n/.test(file.content)
    ? file.content.replace(/(\benv\s*:\s*\{\n)/, `$1${lines}`)
    : /\benv\s*:/.test(file.content)
      ? file.content
      : file.content.replace(/agbossVitest\(\{\n/, `agbossVitest({\n    env: {\n${lines}    },\n`);
  return content === file.content ? [] : [{ path: file.path, content }];
}

/** The variables the generated code reads, for the project's `.env.example` (a file that exists only). */
export function withEnvExample(root: string, variables: readonly string[]): FileToWrite[] {
  if (variables.length === 0 || !existsSync(join(root, ".env.example"))) return [];
  const file = read(root, ".env.example");
  const missing = variables.filter((v) => !new RegExp(`^${v}=`, "m").test(file.content));
  if (missing.length === 0) return [];
  const body = file.content.endsWith("\n") ? file.content : `${file.content}\n`;
  return [{ path: file.path, content: `${body}${missing.map((v) => `${v}=\n`).join("")}` }];
}
