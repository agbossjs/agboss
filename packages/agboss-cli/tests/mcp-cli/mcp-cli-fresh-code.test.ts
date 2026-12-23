/** #1625 — `agboss mcp-cli` answers for the code on disk: a file edited between two calls is read again. */
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { request, type Reply } from "./talk.js";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-fresh-")));
const file = join(root, "pay.application.ts");
const server = spawn(
  process.execPath,
  [
    "--import",
    createRequire(import.meta.url).resolve("tsx"),
    at("../../src/cli/main.ts"),
    "mcp-cli",
    "--cwd",
    root,
  ],
  { stdio: ["pipe", "pipe", "ignore"] },
);
const lines = createInterface({ input: server.stdout });
afterAll(() => {
  server.kill();
  rmSync(root, { recursive: true, force: true });
});

/** The envelope the running server answers `agboss_check` with. */
const checked = (id: number): Promise<unknown> =>
  new Promise((resolve) => {
    const read = (line: string): void => {
      const reply = JSON.parse(line) as Reply;
      if (reply.id !== id) return;
      lines.off("line", read);
      resolve(reply.result?.structuredContent);
    };
    lines.on("line", read);
    server.stdin.write(
      `${JSON.stringify(request(id, "tools/call", { name: "agboss_check", arguments: {} }))}\n`,
    );
  });

it("AC6: agboss_check after an edit judges the edited code, not the code the server loaded first", async () => {
  cpSync(at("../fixtures/cli/prove"), root, { recursive: true });
  mkdirSync(join(root, "node_modules/@agboss"), { recursive: true });
  symlinkSync(at("../../../agboss"), join(root, "node_modules/@agboss/core"));
  const sound = readFileSync(file, "utf8")
    .replace("workflows: [PayWorkflow, LookWorkflow]", "workflows: [LookWorkflow]")
    .replace(/^.*process\.(?:stdout|env).*\n/gmu, "");
  writeFileSync(file, sound);
  const before = await checked(1);
  // a finish named like no finish: `[name.kind-suffix]`
  writeFileSync(file, sound.replace('"looked-workflow-finish"', '"looked"'));

  const after = await checked(2);

  expect(before).toMatchObject({ ok: true });
  expect(after).toMatchObject({ ok: false, error: { code: "check.failed" } });
}, 120_000);
