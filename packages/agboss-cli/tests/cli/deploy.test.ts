/**
 * #1617 AC2 — `agboss deploy generate | check` and `agboss check --deployment`: the manifests of flow-patterns' desk
 * application (SQLite, the default 25 s `shutdownTimeout`) and of one on a shared database, proved by the rules they
 * are checked with: exit 3 with the `[deploy.*]` code of what drifted, exit 0 for what is generated.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { agboss, envelope } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = "src/desk.application.ts";
/** An application on a shared database, with a 5 s `shutdownTimeout`: what Cloud Run and ECS can hold. */
const SHARED = fileURLToPath(
  new URL("../fixtures/cli/deploy/shared.application.ts", import.meta.url),
);
/** An application on a database whose driver has a KEDA wake query, with `deployment.scaleToZero`. */
const RESTING = fileURLToPath(
  new URL("../fixtures/cli/deploy/resting.application.ts", import.meta.url),
);
const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-deploy-"));

interface Body extends Record<string, unknown> {
  readonly ok: boolean;
  readonly warnings?: readonly string[];
  readonly created?: readonly string[];
  readonly error?: { code: string; exitCode: number; message: string; hint?: string };
  readonly result?: {
    target?: string;
    connectionBudget?: string;
    files?: string[];
    written?: string[];
    drainTimeout?: unknown;
    problems?: readonly { readonly code: string; readonly file: string }[];
  };
}
const run = async (argv: readonly string[], application = DESK) => {
  const call = await agboss([...argv, "--application", application, "--json"], FLOW_PATTERNS);
  return { code: call.code, body: envelope(call) as Body };
};
const generate = (target: string, dir: string, ...more: string[]) =>
  run(["deploy", "generate", "--target", target, "--output", dir, ...more]);
const shared = (...argv: string[]) => run(["deploy", ...argv], SHARED);
const edit = (path: string, change: (text: string) => string): void => {
  writeFileSync(path, change(readFileSync(path, "utf8")));
};

describe("#1617 AC2: agboss deploy generate", () => {
  it("writes valid manifests of a unified topology that pass deploy check, for every platform", async () => {
    for (const [target, file, job] of [
      ["kubernetes", "all-deployment.yaml", "migration-job.yaml"],
      ["cloud-run", "all-service.yaml", "migration-job.yaml"],
      ["ecs", "all-task-definition.json", "migration-task-definition.json"],
    ] as const) {
      const dir = dirOf();
      const drain = ["--drain-timeout", "3"];
      const made = await shared("generate", "--target", target, "--output", dir, ...drain);
      expect(made.code).toBe(0);
      expect(made.body.result?.files).toEqual([file, job, "ROLLOUT.md"]);
      expect(readdirSync(dir)).toEqual(["ROLLOUT.md", file, job]);
      const text = readFileSync(join(dir, file), "utf8");
      expect(file.endsWith(".json") ? JSON.parse(text) : parse(text)).toBeTypeOf("object");
      expect(made.body.warnings).toEqual([expect.stringContaining("no setting of the database")]);
      const checked = await shared("check", dir, ...drain);
      expect([checked.code, checked.body.warnings ?? []]).toEqual([0, []]);
    }
  }, 120_000);

  it("--with-api adds the api workload to a split topology, and is refused beside a unified one", async () => {
    const dir = dirOf();
    const argv = ["generate", "--target", "kubernetes", "--output", dir, "--with-api"];
    const unified = await shared(...argv);
    expect([unified.code, unified.body.error?.code]).toEqual([2, "usage.option-value"]);
    expect(unified.body.error?.message).toContain(
      "option --with-api needs --topology split: the one workload of a unified topology already answers execute and resume",
    );
    expect(readdirSync(dir)).toEqual([]);

    const made = await shared(...argv, "--topology", "split");
    expect(made.code).toBe(0);
    expect(made.body.result?.files).toContain("api-deployment.yaml");
    expect((await shared("check", dir)).code).toBe(0);
  }, 60_000);

  it("--drain-timeout is part of the grace that is written and of the one that is asked for", async () => {
    const dir = dirOf();
    await shared("generate", "--target", "kubernetes", "--output", dir, "--drain-timeout", "3");
    expect(readFileSync(join(dir, "all-deployment.yaml"), "utf8")).toContain(
      "terminationGracePeriodSeconds: 23",
    );
    // the default drain is 10 s: the grace made for 3 s is too short for it
    const checked = await shared("check", dir);
    expect([checked.code, checked.body.error?.code]).toEqual([3, "deploy.grace-period-too-short"]);
    const viaCheck = await run(["check", "--deployment", dir, "--drain-timeout", "3"], SHARED);
    expect(viaCheck.body.result).toHaveProperty("deployment.problems", []);
    const bad = await shared("check", dir, "--drain-timeout", "0");
    expect([bad.code, bad.body.error?.code]).toEqual([2, "usage.option-value"]);
  }, 120_000);

  it("on Cloud Run a drain and a shutdown over 8 s together are written with a warning, and fail the check", async () => {
    const dir = dirOf();
    const made = await shared("generate", "--target", "cloud-run", "--output", dir);
    expect(made.code).toBe(0);
    expect(made.body.warnings?.[0]).toContain("the 10 s drainTimeout");
    const checked = await shared("check", dir);
    expect([checked.code, checked.body.error?.code]).toEqual([
      3,
      "deploy.cloud-run-grace-exceeded",
    ]);
  }, 60_000);

  it("SQLite on Kubernetes gets a volume claim, the file on it, and a warning", async () => {
    const dir = dirOf();
    const made = await generate("kubernetes", dir);
    expect(made.code).toBe(0);
    expect(readdirSync(dir)).toEqual(["all-deployment.yaml", "database-volume-claim.yaml"]);
    expect(made.body.warnings).toEqual([expect.stringContaining("PersistentVolumeClaim")]);
    expect(readFileSync(join(dir, "all-deployment.yaml"), "utf8")).toContain(
      "value: /data/agboss.db",
    );
    expect((await run(["deploy", "check", dir])).code).toBe(0);
  }, 60_000);

  it.each(["cloud-run", "ecs"])(
    "SQLite on %s, which keeps no file, is not written (exit 3)",
    async (target) => {
      const dir = dirOf();
      const made = await generate(target, dir);
      expect([made.code, made.body.error?.code]).toEqual([3, "deploy.sqlite-without-volume"]);
      expect(readdirSync(dir)).toEqual([]);
    },
    60_000,
  );

  it("prints the manifests, each under its name, when no --output is given", async () => {
    const argv = ["deploy", "generate", "--target", "kubernetes", "--application", DESK];
    const { code, stdout } = await agboss(argv, FLOW_PATTERNS);
    expect(code).toBe(0);
    expect(stdout).toContain("# database-volume-claim.yaml\n");
    expect(stdout).toContain("# all-deployment.yaml\n");
    expect(stdout).toContain("kind: Deployment");

    const json = await run(["deploy", "generate", "--target", "kubernetes"]);
    expect(json.code).toBe(0);
    expect(json.body.result?.written).toEqual([]);
    expect(json.body.created).toBeUndefined();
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
    const firstText = await agboss(
      ["deploy", "generate", "--target", "kubernetes", "--output", dir, "--application", DESK],
      FLOW_PATTERNS,
    );
    expect(firstText.code).toBe(0);
    expect(firstText.stdout).toContain(`wrote ${join(dir, "all-deployment.yaml")}`);
    const againText = await agboss(
      ["deploy", "generate", "--target", "kubernetes", "--output", dir, "--application", DESK],
      FLOW_PATTERNS,
    );
    expect(againText.code).toBe(0);
    expect(againText.stdout).toContain(`unchanged ${join(dir, "all-deployment.yaml")}`);
    const again = await generate("kubernetes", dir);
    expect(again.code).toBe(0);
    expect(again.body.result?.written).toEqual([]);
    expect(again.body.created).toBeUndefined();
    // when only one of two files differs, --force rewrites only the differing one and leaves the other untouched
    edit(join(dir, "all-deployment.yaml"), (text) => `${text}# edited-once\n`);
    const partialText = await agboss(
      [
        "deploy",
        "generate",
        "--target",
        "kubernetes",
        "--output",
        dir,
        "--force",
        "--application",
        DESK,
      ],
      FLOW_PATTERNS,
    );
    expect(partialText.code).toBe(0);
    expect(partialText.stdout).toContain(`unchanged ${join(dir, "database-volume-claim.yaml")}`);
    expect(partialText.stdout).toContain(`wrote ${join(dir, "all-deployment.yaml")}`);
    // regenerate both modified to verify conflict message and full --force overwrite
    edit(join(dir, "all-deployment.yaml"), (text) => `${text}# edited\n`);
    edit(join(dir, "database-volume-claim.yaml"), (text) => `${text}# edited\n`);
    const refused = await generate("kubernetes", dir);
    expect(refused.code).toBe(4);
    expect(refused.body.error?.code).toBe("deploy.output-exists");
    expect(refused.body.error?.message).toBe(
      `database-volume-claim.yaml, all-deployment.yaml exist in ${dir} and differ from what is generated`,
    );
    expect(refused.body.error?.hint).toBe("--force overwrites them");
    const forced = await generate("kubernetes", dir, "--force");
    expect(forced.body.result?.written).toEqual([
      "database-volume-claim.yaml",
      "all-deployment.yaml",
    ]);
    expect(forced.body.created).toEqual([
      join(dir, "database-volume-claim.yaml"),
      join(dir, "all-deployment.yaml"),
    ]);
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
    expect([reversed.code, reversed.body.error?.code, reversed.body.error?.message]).toEqual([
      2,
      "usage.option-value",
      "--min-replicas 3 is above --max-replicas 2 — see agboss help deploy",
    ]);
    const text = await generate("kubernetes", dirOf(), "--max-replicas", "many");
    expect([text.code, text.body.error?.code, text.body.error?.message]).toEqual([
      2,
      "usage.option-value",
      'option --max-replicas needs a whole number of at least 1, not "many" — see agboss help deploy',
    ]);
  }, 60_000);

  it("a worker at zero is not written: no deployment.scaleToZero, and nothing that wakes it from the store", async () => {
    const made = await generate("kubernetes", dirOf(), "--min-replicas", "0");
    expect(made.code).toBe(3);
    expect(made.body.error?.code).toBe("deploy.scale-to-zero-without-app-flag");
    expect(JSON.stringify(made.body)).toContain("deploy.scale-to-zero-missing-store-trigger");
  }, 60_000);

  it("--keda: a pool that rests at zero, woken by the wake query of its own driver, passes deploy check", async () => {
    const dir = dirOf();
    const zero = ["--topology", "split", "--min-replicas", "0", "--keda"];
    const argv = ["deploy", "generate", "--target", "kubernetes", "--output", dir, ...zero];
    const made = await run(argv, RESTING);

    expect(made.code).toBe(0);
    expect(made.body.warnings?.join(" ")).toContain("Secret resting-application-database");
    // no build manifest here: the image may be another build than this start
    expect(made.body.warnings?.join(" ")).toContain("the wake query names no build");
    expect(parse(readFileSync(join(dir, "worker-scaled-object.yaml"), "utf8"))).toMatchObject({
      spec: {
        minReplicaCount: 0,
        triggers: [
          {
            type: "postgresql",
            metadata: {
              query: 'SELECT count(*) FROM "app".agboss_execution_records',
              targetQueryValue: "6",
            },
          },
        ],
      },
    });
    const checked = await run(["deploy", "check", dir], RESTING);
    expect([checked.code, checked.body.warnings ?? []]).toEqual([0, []]);
  }, 60_000);

  it.each([
    ["a driver with no wake query", ["--target", "kubernetes"], SHARED],
    ["a platform with no KEDA", ["--target", "ecs"], RESTING],
  ])(
    "--keda on %s writes nothing (exit 3)",
    async (_name, target, application) => {
      const dir = dirOf();
      const argv = ["deploy", "generate", ...target, "--output", dir, "--keda"];
      const { code, body } = await run(argv, application);
      expect([code, body.error?.code]).toEqual([3, "deploy.wake-query-missing"]);
      expect(readdirSync(dir)).toEqual([]);
      const plain = await agboss(
        ["deploy", "generate", ...target, "--output", dir, "--keda", "--application", application],
        FLOW_PATTERNS,
      );
      expect(plain.code).toBe(3);
      expect(plain.stdout).toContain("[deploy.wake-query-missing]");
    },
    60_000,
  );

  it("--max-db-connections: a deployment over the database's limit is not written (exit 3)", async () => {
    const dir = dirOf();
    const argv = ["generate", "--target", "kubernetes", "--output", dir, "--max-db-connections"];
    // 4 replicas and the migration, a pool of 8 each: 40
    const over = await shared(...argv, "40");
    expect([over.code, over.body.error?.code]).toEqual([3, "deploy.connection-budget-exceeded"]);
    expect(readdirSync(dir)).toEqual([]);
    expect((await shared(...argv, "41")).code).toBe(0);
    const bad = await shared(...argv, "0");
    expect([bad.code, bad.body.error?.code]).toEqual([2, "usage.option-value"]);
  }, 60_000);
});

describe("#1617 AC2: agboss deploy check and agboss check --deployment", () => {
  it("fails a manifest that drifted, naming the code, and the same through agboss check --deployment", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    expect((await run(["deploy", "check", dir])).code).toBe(0);
    edit(join(dir, "all-deployment.yaml"), (text) =>
      text.replace("terminationGracePeriodSeconds: 50", "terminationGracePeriodSeconds: 25"),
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
    await generate("kubernetes", dir);
    const file = join(dir, "all-deployment.yaml");
    expect((await run(["deploy", "check", file])).code).toBe(0);
    const viaCheck = await run(["check", "--deployment", file]);
    expect(viaCheck.code).toBe(0);
    expect(viaCheck.body.result).toHaveProperty("deployment");
  }, 120_000);

  it("a manifest that is no YAML is [deploy.manifest-unreadable]; a path that is not there is exit 2", async () => {
    const dir = dirOf();
    writeFileSync(join(dir, "x.yaml"), "run: [\n");
    const unreadable = await run(["deploy", "check", dir]);
    expect([unreadable.code, unreadable.body.error?.code]).toEqual([
      3,
      "deploy.manifest-unreadable",
    ]);
    const missing = await run(["deploy", "check", join(dir, "nowhere")]);
    expect([missing.code, missing.body.error?.code, missing.body.error?.message]).toEqual([
      2,
      "deploy.path-not-found",
      `${join(dir, "nowhere")} does not exist — see agboss help deploy`,
    ]);
    const none = await run(["deploy", "check"]);
    expect([none.code, none.body.error?.code, none.body.error?.message]).toEqual([
      2,
      "usage.missing-argument",
      "pass the manifests: a file or a folder — see agboss help deploy",
    ]);
    writeFileSync(join(dir, "x.yaml"), "kind: ConfigMap\n");
    expect((await run(["deploy", "check", dir])).body.error?.code).toBe("deploy.no-workload");
    writeFileSync(join(dir, "broken.yaml.bak"), "run: [\n");
    expect((await run(["deploy", "check", dir])).body.error?.code).toBe("deploy.no-workload");
    writeFileSync(join(dir, "bad.yml"), "run: [\n");
    expect((await run(["deploy", "check", dir])).body.error?.code).toBe(
      "deploy.manifest-unreadable",
    );
  }, 120_000);

  it("says which drain it counted with when --drain-timeout is not given, in both commands, passing or failing", async () => {
    const dir = dirOf();
    const written = ["deploy", "generate", "--target", "kubernetes", "--output", dir];
    const check = ["deploy", "check", dir];
    const assumed = "counted with a drain of 10 s, the default of serveAppHttp";
    const textOf = async (argv: readonly string[]) =>
      (await agboss([...argv, "--application", SHARED], FLOW_PATTERNS)).stdout;

    expect(await textOf(written)).toContain(assumed);
    expect(await textOf(check)).toContain(assumed);
    expect(await textOf(["check", "--deployment", dir])).toContain(assumed);
    expect(await textOf([...check, "--drain-timeout", "10"])).not.toContain(assumed);
    edit(join(dir, "all-deployment.yaml"), (text) =>
      text.replace("terminationGracePeriodSeconds: 30", "terminationGracePeriodSeconds: 29"),
    );
    expect(await textOf(check)).toContain(assumed);
    const drainOf = async (...more: string[]) =>
      (await shared("check", dir, ...more)).body.result?.drainTimeout;
    expect(await drainOf()).toEqual({ seconds: 10, isAssumed: true });
    expect(await drainOf("--drain-timeout", "3")).toEqual({ seconds: 3, isAssumed: false });
  }, 120_000);

  it("fails the drop of the volume of a SQLite file", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    edit(join(dir, "all-deployment.yaml"), (text) =>
      text.replace(/persistentVolumeClaim:\n\s+claimName: \S+/, "emptyDir: {}"),
    );
    const checked = await run(["deploy", "check", dir]);
    expect([checked.code, checked.body.error?.code]).toEqual([3, "deploy.sqlite-without-volume"]);
  }, 60_000);

  it("what is not verified is exit 10 in both commands, neither a pass nor a broken rule", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    mkdirSync(join(dir, "more.yaml"));
    writeFileSync(
      join(dir, "z.yaml"),
      "kind: CronJob\nspec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: a }] } } } } }\n",
    );
    const checked = await run(["deploy", "check", dir]);
    expect(checked.code).toBe(10);
    expect(checked.body).toMatchObject({
      ok: false,
      warnings: [],
      error: { code: "deploy.workload-not-checked", exitCode: 10 },
      result: { verdict: "unverified" },
    });
    expect(checked.body.error?.message).toContain("no rule is broken, but 2 point(s)");
    const viaCheck = await run(["check", "--deployment", dir]);
    expect([viaCheck.code, viaCheck.body.error?.code]).toEqual([10, "deploy.workload-not-checked"]);
    const text = await agboss(["deploy", "check", dir, "--application", DESK], FLOW_PATTERNS);
    expect(text.stdout).toContain(
      "z.yaml: [deploy.workload-not-checked] CronJob CronJob runs containers",
    );
    expect(text.stdout).toContain("more.yaml is a folder of its own");
    expect(text.stdout).toContain(
      `not verified: ${join(dir, "more.yaml")}: [deploy.workload-not-checked]`,
    );
    expect(text.stdout).not.toContain("agree with the application");
    // a broken rule comes before what is not verified
    edit(join(dir, "all-deployment.yaml"), (one) =>
      one.replace("terminationGracePeriodSeconds: 50", "terminationGracePeriodSeconds: 5"),
    );
    const broken = await run(["deploy", "check", dir]);
    expect([broken.code, broken.body.error?.code]).toEqual([3, "deploy.grace-period-too-short"]);
    expect(broken.body.result).toMatchObject({ verdict: "broken" });
  }, 120_000);

  it("the connection budget needs a shared database: SQLite has none to exceed", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    expect((await run(["deploy", "check", dir, "--max-db-connections", "1"])).code).toBe(0);
    const bad = await run(["deploy", "check", dir, "--max-db-connections", "0"]);
    expect([bad.code, bad.body.error?.code]).toEqual([2, "usage.option-value"]);
  }, 120_000);

  it("--workload names the application's among others; --json says that SQLite needs no budget", async () => {
    const dir = dirOf();
    await generate("kubernetes", dir);
    const name =
      /name: (\S+)/.exec(readFileSync(join(dir, "all-deployment.yaml"), "utf8"))?.[1] ?? "";
    edit(join(dir, "all-deployment.yaml"), (text) => text.replaceAll(/^.*agboss\.dev.*\n/gm, ""));
    writeFileSync(
      join(dir, "redis.yaml"),
      "kind: Deployment\nmetadata: { name: redis }\nspec: { replicas: 1, template: { spec: { containers: [{ name: redis, image: redis }] } } }\n",
    );
    const open = await run(["deploy", "check", dir]);
    expect([open.code, open.body.error?.code]).toEqual([10, "deploy.workload-not-recognised"]);
    const named = await run(["deploy", "check", dir, "--workload", ` ${name},`]);
    expect(named.code).toBe(0);
    expect(named.body.result).toMatchObject({
      verdict: "agrees",
      connectionBudget: "not-needed",
      workloads: [{ name }],
    });
    expect(named.body.warnings?.join()).toContain("Deployment/redis");

    const plainWarned = await agboss(
      ["deploy", "check", dir, "--workload", name, "--application", DESK],
      FLOW_PATTERNS,
    );
    expect(plainWarned.code).toBe(0);
    expect(plainWarned.stdout.trimEnd().split("\n")).toContain(
      `the manifests in ${dir} agree with the application; 1 warning(s)`,
    );
    expect(plainWarned.stdout).not.toContain("not checked");

    const sharedDir = dirOf();
    await shared(
      "generate",
      "--target",
      "kubernetes",
      "--output",
      sharedDir,
      "--drain-timeout",
      "3",
    );
    const uncheckedBudget = await agboss(
      ["deploy", "check", sharedDir, "--drain-timeout", "3", "--application", SHARED],
      FLOW_PATTERNS,
    );
    expect(uncheckedBudget.code).toBe(0);
    expect(uncheckedBudget.stdout).toContain(
      `the manifests in ${sharedDir} agree with the application; the connection budget was not checked: give --max-db-connections`,
    );
    const checkedBudgetJson = await shared(
      "check",
      sharedDir,
      "--drain-timeout",
      "3",
      "--max-db-connections",
      "100",
    );
    expect(checkedBudgetJson.code).toBe(0);
    expect(checkedBudgetJson.body.result?.connectionBudget).toBe("checked");
    const uncheckedBudgetJson = await shared("check", sharedDir, "--drain-timeout", "3");
    expect(uncheckedBudgetJson.body.result?.connectionBudget).toBe("not-checked");
    const checkedBudgetText = await agboss(
      [
        "deploy",
        "check",
        sharedDir,
        "--drain-timeout",
        "3",
        "--max-db-connections",
        "100",
        "--application",
        SHARED,
      ],
      FLOW_PATTERNS,
    );
    expect(checkedBudgetText.code).toBe(0);
    expect(checkedBudgetText.stdout.trimEnd().split("\n")).toContain(
      `the manifests in ${sharedDir} agree with the application`,
    );
    expect(checkedBudgetText.stdout).not.toContain("not checked");
  }, 120_000);
});

describe("#1662: agboss deploy helm", () => {
  it("writes a Helm v2 chart with nested templates/ and migration hooks", async () => {
    const dir = dirOf();
    const made = await shared("helm", "--topology", "split", "--output", dir);

    expect(made.code).toBe(0);
    expect(made.body.result?.target).toBe("helm");
    expect(made.body.result?.files).toEqual([
      "Chart.yaml",
      "values.yaml",
      "templates/_helpers.tpl",
      "templates/ingress-deployment.yaml",
      "templates/worker-deployment.yaml",
      "templates/migration-job.yaml",
      "ROLLOUT.md",
    ]);
    expect(existsSync(join(dir, "Chart.yaml"))).toBe(true);
    expect(existsSync(join(dir, "templates/worker-deployment.yaml"))).toBe(true);
    expect(readFileSync(join(dir, "templates/migration-job.yaml"), "utf8")).toContain(
      '"helm.sh/hook": pre-install,pre-upgrade',
    );
    expect(parse(readFileSync(join(dir, "Chart.yaml"), "utf8"))).toMatchObject({
      apiVersion: "v2",
      type: "application",
    });
    expect(parse(readFileSync(join(dir, "values.yaml"), "utf8"))).toMatchObject({
      topology: "split",
    });
  }, 60_000);

  it("refuses to write a chart that breaks the database connection budget (exit 3)", async () => {
    const dir = dirOf();
    const refused = await shared("helm", "--output", dir, "--max-db-connections", "40");

    expect([refused.code, refused.body.error?.code]).toEqual([
      3,
      "deploy.connection-budget-exceeded",
    ]);
    expect(readdirSync(dir)).toEqual([]);
  }, 60_000);
});
