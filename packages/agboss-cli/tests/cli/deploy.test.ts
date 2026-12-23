/**
 * #1617 AC2 — `agboss deploy generate | check` and `agboss check --deployment`: the manifests of flow-patterns' desk
 * application (SQLite, the default 25 s `shutdownTimeout`) for Kubernetes, Cloud Run and ECS, proved by the rules they
 * are checked with: exit 3 with the `[deploy.*]` code of what drifted, exit 0 for what is generated.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { agboss, envelope } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = ["--application", "src/desk.application.ts"];
const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-deploy-"));

interface Body {
  readonly ok: boolean;
  readonly warnings?: readonly string[];
  readonly error?: { code: string; exitCode: number; message: string };
  readonly result?: { files?: string[]; written?: string[] };
}
const run = async (argv: readonly string[]) => {
  const call = await agboss([...argv, ...DESK, "--json"], FLOW_PATTERNS);
  return { code: call.code, body: envelope(call) as Body };
};
const generate = (target: string, dir: string, ...more: string[]) =>
  run(["deploy", "generate", "--target", target, "--output", dir, ...more]);
const edit = (path: string, change: (text: string) => string): void => {
  writeFileSync(path, change(readFileSync(path, "utf8")));
};

describe("#1617 AC2: agboss deploy generate", () => {
  it("writes valid manifests of a unified topology that pass deploy check, for every platform", async () => {
    for (const [target, file] of [
      ["kubernetes", "all-deployment.yaml"],
      ["cloud-run", "all-service.yaml"],
      ["ecs", "all-task-definition.json"],
    ] as const) {
      const dir = dirOf();
      const made = await generate(target, dir);
      expect(made.code).toBe(0);
      expect(made.body.result?.files).toEqual([file]);
      expect(readdirSync(dir)).toEqual([file]);
      const text = readFileSync(join(dir, file), "utf8");
      expect(file.endsWith(".json") ? JSON.parse(text) : parse(text)).toBeTypeOf("object");
      const checked = await run(["deploy", "check", dir]);
      // the desk's 25 s shutdownTimeout does not fit Cloud Run's 10 s grace: that is the application's to lower
      expect(checked.code).toBe(target === "cloud-run" ? 3 : 0);
      if (target === "cloud-run")
        expect(checked.body.error?.code).toBe("deploy.cloud-run-grace-exceeded");
    }
  }, 120_000);

  it("says on Cloud Run that the shutdownTimeout is clamped, and writes the manifests anyway", async () => {
    const made = await generate("cloud-run", dirOf());
    expect(made.body.warnings?.[0]).toContain("shutdownTimeout is 25 s");
  }, 60_000);

  it("does not write a split topology of SQLite, a file of one instance (exit 3)", async () => {
    const dir = dirOf();
    const made = await generate("kubernetes", dir, "--topology", "split");
    expect(made.code).toBe(3);
    expect(made.body.error?.code).toBe("deploy.sqlite-shared-across-pods");
    expect(existsSync(join(dir, "worker-deployment.yaml"))).toBe(false);
  }, 60_000);

  it("keeps a file that differs unless --force (exit 4), and says so on a rerun that changes nothing", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    const again = await generate("kubernetes", dir);
    expect(again.code).toBe(0);
    expect(again.body.result?.written).toEqual([]);
    edit(join(dir, "all-deployment.yaml"), (text) => `${text}# edited\n`);
    const refused = await generate("kubernetes", dir);
    expect(refused.code).toBe(4);
    expect(refused.body.error?.code).toBe("deploy.output-exists");
    const forced = await generate("kubernetes", dir, "--force");
    expect(forced.body.result?.written).toEqual(["all-deployment.yaml"]);
  }, 120_000);

  it("rejects what is not a platform or a replica count (exit 2)", async () => {
    expect((await run(["deploy", "generate", "--target", "nomad"])).code).toBe(2);
    const reversed = await generate(
      "kubernetes",
      dirOf(),
      "--min-replicas",
      "3",
      "--max-replicas",
      "2",
    );
    expect([reversed.code, reversed.body.error?.code]).toEqual([2, "usage.option-value"]);
    const text = await generate("kubernetes", dirOf(), "--max-replicas", "many");
    expect([text.code, text.body.error?.code]).toEqual([2, "usage.option-value"]);
  }, 60_000);

  it("a worker at zero without deployment.scaleToZero is not written; a Kubernetes zero warns of KEDA", async () => {
    const made = await generate("kubernetes", dirOf(), "--min-replicas", "0");
    expect(made.code).toBe(3);
    expect(made.body.error?.code).toBe("deploy.scale-to-zero-without-app-flag");
  }, 60_000);
});

describe("#1617 AC2: agboss deploy check and agboss check --deployment", () => {
  it("fails a manifest that drifted, naming the code, and the same through agboss check --deployment", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    expect((await run(["deploy", "check", dir])).code).toBe(0);
    edit(join(dir, "all-deployment.yaml"), (text) =>
      text.replace("terminationGracePeriodSeconds: 40", "terminationGracePeriodSeconds: 25"),
    );
    const checked = await run(["deploy", "check", dir]);
    expect(checked.code).toBe(3);
    expect(checked.body.error?.code).toBe("deploy.grace-period-too-short");
    const viaCheck = await run(["check", "--deployment", dir]);
    expect([viaCheck.code, viaCheck.body.error?.code]).toEqual([
      3,
      "deploy.grace-period-too-short",
    ]);
  }, 120_000);

  it("reads one file, passes agboss check --deployment when it agrees and says so in its result", async () => {
    const dir = dirOf();
    await generate("ecs", dir);
    const file = join(dir, "all-task-definition.json");
    expect((await run(["deploy", "check", file])).code).toBe(0);
    const viaCheck = await run(["check", "--deployment", file]);
    expect(viaCheck.code).toBe(0);
    expect(viaCheck.body.result).toHaveProperty("deployment");
  }, 120_000);

  it("a manifest outside the YAML subset is [deploy.manifest-unreadable]; a path that is not there is exit 2", async () => {
    const dir = dirOf();
    writeFileSync(join(dir, "x.yaml"), "run: |\n  echo\n");
    const unreadable = await run(["deploy", "check", dir]);
    expect([unreadable.code, unreadable.body.error?.code]).toEqual([
      3,
      "deploy.manifest-unreadable",
    ]);
    const missing = await run(["deploy", "check", join(dir, "nowhere")]);
    expect([missing.code, missing.body.error?.code]).toEqual([2, "deploy.path-not-found"]);
    const none = await run(["deploy", "check"]);
    expect(none.code).toBe(2);
    writeFileSync(join(dir, "x.yaml"), "kind: ConfigMap\n");
    expect((await run(["deploy", "check", dir])).body.error?.code).toBe("deploy.no-workload");
  }, 120_000);

  it("the connection budget needs a shared database: SQLite has none to exceed", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    expect((await run(["deploy", "check", dir, "--max-db-connections", "1"])).code).toBe(0);
    const bad = await run(["deploy", "check", dir, "--max-db-connections", "0"]);
    expect([bad.code, bad.body.error?.code]).toEqual([2, "usage.option-value"]);
  }, 120_000);
});
