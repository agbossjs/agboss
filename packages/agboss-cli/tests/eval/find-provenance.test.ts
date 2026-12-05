/**
 * #1471 — `agboss eval find-provenance`: the files of a project that name an execution, a thread or a tenant an erasure
 * reached, from the ids given or from the manifest `agboss erase … --provenance-manifest-out` wrote: file, line and id, never a
 * line's text; a manifest that is none is refused; nothing to look for is a usage error.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "../cli/agboss.js";

const project = mkdtempSync(join(tmpdir(), "agboss-provenance-"));
const aside = mkdtempSync(join(tmpdir(), "agboss-provenance-manifest-"));
mkdirSync(join(project, "eval-suites"), { recursive: true });
mkdirSync(join(project, "node_modules", "dep"), { recursive: true });
writeFileSync(
  join(project, "eval-suites", "refunds.eval-drafts.json"),
  `{\n  "drafts": [{ "provenance": { "tenantId": "acme", "executionId": "exec-1" } }]\n}\n`,
);
writeFileSync(
  join(project, "eval-suites", "refunds.eval-suite.ts"),
  `// from thread t-77\nexport const secret = "do not print this line";\n`,
);
writeFileSync(join(project, "node_modules", "dep", "index.js"), `exports.x = "exec-1";\n`);
writeFileSync(
  join(aside, "manifest.jsonl"),
  `{"kind":"execution","tenantId":"acme","id":"exec-1"}\n{"kind":"thread","tenantId":"acme","id":"t-77"}\n`,
);
writeFileSync(join(aside, "broken.jsonl"), `not json\n`);

interface Found {
  readonly scanned: number;
  readonly matches: readonly { file: string; line: number; kind: string; id: string }[];
}

const run = async (...args: readonly string[]) =>
  agboss(["eval", "find-provenance", "--project", project, "--json", ...args], project, {});

describe("#1471: agboss eval find-provenance", () => {
  it("finds an execution id, a tenant and a thread by whole token, and never prints a line's text", async () => {
    const done = await run("--execution", "exec-1,exec-9", "--thread", "t-77", "--tenant", "acme");
    expect(done.code).toBe(0);
    const found = envelope(done).result as Found;
    expect(found.matches).toStrictEqual([
      { file: "eval-suites/refunds.eval-drafts.json", line: 2, kind: "execution", id: "exec-1" },
      { file: "eval-suites/refunds.eval-drafts.json", line: 2, kind: "tenant", id: "acme" },
      { file: "eval-suites/refunds.eval-suite.ts", line: 1, kind: "thread", id: "t-77" },
    ]);
    expect(done.stdout).not.toContain("do not print this line");
  });

  it("reads the manifest an erasure wrote, and says so when nothing is named", async () => {
    const fromFile = envelope(await run("--from-file", join(aside, "manifest.jsonl")))
      .result as Found;
    expect(fromFile.matches.map((one) => `${one.kind} ${one.id}`)).toStrictEqual([
      "execution exec-1",
      "thread t-77",
    ]);
    const none = envelope(await run("--execution", "exec-404")).result as Found;
    expect(none.matches).toStrictEqual([]);
  });

  it("a manifest that is none is refused (exit 3), and no needle at all is a usage error (exit 2)", async () => {
    const broken = await run("--from-file", join(aside, "broken.jsonl"));
    expect(broken.code).toBe(3);
    expect(envelope(broken)).toMatchObject({ error: { code: "erase.manifest-invalid" } });
    const empty = await run();
    expect(empty.code).toBe(2);
  });
});
