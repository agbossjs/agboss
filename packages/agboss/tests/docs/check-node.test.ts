/**
 * #1253: `scripts/check-node.mjs` stops `npm run check` when the Node major differs from `.nvmrc`,
 * unless `AGBOSS_ALLOW_ANY_NODE=1` opts out.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runNode } from "../helpers/process.js";

const SCRIPT = new URL("../../../../scripts/check-node.mjs", import.meta.url).pathname;
const CURRENT_MAJOR = process.versions.node.split(".")[0] ?? "";
const OTHER_MAJOR = CURRENT_MAJOR === "99" ? "98" : "99";

const tempDirs: string[] = [];

function sandboxWithNvmrc(nvmrc: string): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-check-node-"));
  tempDirs.push(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  const copy = join(root, "scripts", "check-node.mjs");
  copyFileSync(SCRIPT, copy);
  writeFileSync(join(root, ".nvmrc"), nvmrc);
  return copy;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("#1253: scripts/check-node.mjs", () => {
  it("passes when the running Node major matches .nvmrc", async () => {
    const script = sandboxWithNvmrc(`${CURRENT_MAJOR}\n`);

    const run = await runNode([script], { env: { ...process.env, AGBOSS_ALLOW_ANY_NODE: "" } });

    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
  });

  it("strips a leading v and minor/patch segments from .nvmrc", async () => {
    const script = sandboxWithNvmrc(`v${CURRENT_MAJOR}.16.0\n`);

    const run = await runNode([script], { env: { ...process.env, AGBOSS_ALLOW_ANY_NODE: "" } });

    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
  });

  it("fails when the running Node major differs from .nvmrc", async () => {
    const script = sandboxWithNvmrc(`${OTHER_MAJOR}\n`);

    const run = await runNode([script], { env: { ...process.env, AGBOSS_ALLOW_ANY_NODE: "" } });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Node ${process.versions.node}`);
    expect(run.stderr).toContain(`.nvmrc says ${OTHER_MAJOR}`);
    expect(run.stderr).toContain("AGBOSS_ALLOW_ANY_NODE=1");
  });

  it("fails when AGBOSS_ALLOW_ANY_NODE is set to a value other than 1", async () => {
    const script = sandboxWithNvmrc(`${OTHER_MAJOR}\n`);

    const run = await runNode([script], { env: { ...process.env, AGBOSS_ALLOW_ANY_NODE: "0" } });

    expect(run.status).toBe(1);
  });

  it("passes on a Node major mismatch when AGBOSS_ALLOW_ANY_NODE=1", async () => {
    const script = sandboxWithNvmrc(`${OTHER_MAJOR}\n`);

    const run = await runNode([script], { env: { ...process.env, AGBOSS_ALLOW_ANY_NODE: "1" } });

    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
  });
});
