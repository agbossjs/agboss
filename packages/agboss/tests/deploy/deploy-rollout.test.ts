/**
 * #1617: the script of `ROLLOUT.md`, run by a real shell against programs that stand for `kubectl`, `aws` and `gcloud`: a failed migration is
 * noticed at once, a slow one is waited for and neither deleted nor started twice, and nothing goes on after a failure.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeployTarget, generateDeployment } from "../../src/deploy/index.js";
import { runProcess } from "../helpers/process.js";
import { QUICK, REQUEST } from "./facts.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rollout-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rolloutOf = (target: DeployTarget): string =>
  generateDeployment(QUICK, { ...REQUEST, target }).files.find(({ path }) => path === "ROLLOUT.md")
    ?.content ?? "";

/** The first block of commands of the text: the release itself. */
const scriptOf = (text: string): string => /```sh\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";

/** A program that writes what it was called with, then runs `body`: `$N` is how often it was called with the same first three words. */
function stub(name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s %s\\n' ${name} "$*" >> "${dir}/calls"
KEY=$(printf '%s' "$1-$2-$3" | tr '/ ' '__')
echo x >> "${dir}/count-$KEY"
N=$(($(wc -l < "${dir}/count-$KEY")))
${body}
`,
  );
  chmodSync(path, 0o755);
}

async function release(target: DeployTarget, env: Record<string, string> = {}) {
  stub("sleep", "");
  const run = await runProcess("/bin/sh", [], {
    input: scriptOf(rolloutOf(target)),
    env: { PATH: `${dir}:/usr/bin:/bin`, REGION: "r", CLUSTER: "c", NETWORK: "n", ...env },
  });
  const calls = existsSync(join(dir, "calls"))
    ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
    : [];
  return {
    code: run.status,
    stderr: run.stderr,
    calls,
    counted: (part: string) => calls.filter((call) => call.includes(part)).length,
  };
}

describe("#1617: ROLLOUT.md on Kubernetes", () => {
  const INGRESS = "kubectl apply -f ingress-deployment.yaml";
  const WORKER = "kubectl apply -f worker-deployment.yaml";
  const job = (state: string): void => {
    stub("kubectl", `case "$1" in get) ${state} ;; esac`);
  };

  it("applies the workloads when the Job is Complete", async () => {
    job('echo "SuccessCriteriaMet Complete "');
    const { code, calls } = await release(DeployTarget.Kubernetes);
    expect(code).toBe(0);
    expect(calls[0]).toBe("kubectl apply -f migration-job.yaml");
    expect(calls.slice(-2)).toEqual([INGRESS, WORKER]);
  });

  it("a Job that has Failed ends it at the first look, and applies nothing", async () => {
    job('echo "FailureTarget Failed "');
    const { code, stderr, counted } = await release(DeployTarget.Kubernetes);
    expect(code).toBe(1);
    expect(stderr).toContain("the migration has failed");
    expect([counted("kubectl get"), counted("deployment.yaml"), counted("sleep")]).toEqual([
      1, 0, 0,
    ]);
  });

  it("a slow Job is waited for: not deleted, and applied once", async () => {
    job('[ "$N" -lt 300 ] || echo "Complete "');
    const { code, calls, counted } = await release(DeployTarget.Kubernetes);
    expect(code).toBe(0);
    expect([counted("migration-job.yaml"), counted("delete"), counted("kubectl get")]).toEqual([
      1, 0, 300,
    ]);
    expect(calls.at(-1)).toBe(WORKER);
  }, 60_000);

  it.each(["apply", "get"])("a kubectl %s that fails ends it", async (verb) => {
    stub("kubectl", `case "$1" in ${verb}) exit 3 ;; get) echo Complete ;; esac`);
    const { code, counted } = await release(DeployTarget.Kubernetes);
    expect(code).toBe(3);
    expect(counted("deployment.yaml")).toBe(0);
  });

  it("the Job is deleted only when it has Failed", () => {
    const text = rolloutOf(DeployTarget.Kubernetes);
    expect(text.indexOf("Only when its conditions say `Failed`")).toBeGreaterThan(0);
    expect(text.indexOf("kubectl delete job")).toBeGreaterThan(
      text.indexOf("Only when its conditions say `Failed`"),
    );
  });
});

describe("#1617: ROLLOUT.md on ECS", () => {
  interface Task {
    readonly started?: string;
    /** The task of this release that a script cut before left running. */
    readonly running?: string;
    readonly status?: string;
    readonly code?: string;
  }
  const ecs = ({
    started = "arn:task",
    running = "None",
    status = "echo STOPPED",
    code = "0",
  }: Task): void => {
    stub(
      "aws",
      `case "$*" in
  *register-task-definition*migration*) echo arn:migration:7 ;;
  *register-task-definition*) echo arn:workload:9 ;;
  *list-tasks*) echo "${running}" ;;
  *run-task*) echo "${started}" ;;
  *lastStatus*) S=$(cat "${dir}/seen" 2>/dev/null | wc -l); echo x >> "${dir}/seen"; ${status} ;;
  *exitCode*) echo "${code}" ;;
esac`,
    );
  };

  it("runs the revision it registered, then updates each service to its own", async () => {
    ecs({});
    const { code, calls, counted } = await release(DeployTarget.Ecs);
    expect(code).toBe(0);
    expect(calls.find((call) => call.includes("run-task"))).toContain(
      "--task-definition arn:migration:7",
    );
    expect(counted("update-service")).toBe(2);
    expect(calls.at(-1)).toContain("--task-definition arn:workload:9");
  });

  it.each([
    ["1", "exit code 1"],
    ["None", "exit code None"],
    ["", "exit code )"],
  ])("a task that stopped with the exit code %j updates nothing", async (given, said) => {
    ecs({ code: given });
    const { code, stderr, counted } = await release(DeployTarget.Ecs);
    expect(code).toBe(1);
    expect(stderr).toContain(said);
    expect(counted("update-service")).toBe(0);
  });

  it.each(["", "None"])(
    "a task that did not start (%j) ends it: nothing is waited for",
    async (started) => {
      ecs({ started });
      const { code, stderr, counted } = await release(DeployTarget.Ecs);
      expect([code, counted("describe-tasks"), counted("update-service")]).toEqual([1, 0, 0]);
      expect(stderr).toContain("did not start");
    },
  );

  it("a slow task is waited for beyond the ten minutes of `aws ecs wait`, and started once", async () => {
    ecs({ status: 'if [ "$S" -lt 150 ]; then echo RUNNING; else echo STOPPED; fi' });
    const { code, counted } = await release(DeployTarget.Ecs);
    expect([code, counted("run-task"), counted("lastStatus"), counted("update-service")]).toEqual([
      0, 1, 151, 2,
    ]);
  }, 60_000);

  it("a script that was cut and is started again waits for the task it left, and starts none", async () => {
    ecs({ running: "arn:running" });
    const { code, counted } = await release(DeployTarget.Ecs);
    expect([code, counted("run-task"), counted("--tasks arn:running")]).toEqual([0, 0, 2]);
  });

  it("a TASK, exported for the last release, does not stand for the migration of this one", async () => {
    ecs({});
    const { code, counted } = await release(DeployTarget.Ecs, { TASK: "arn:of-the-last-release" });
    expect([code, counted("run-task"), counted("arn:of-the-last-release")]).toEqual([0, 1, 0]);
    expect(counted("--tasks arn:task")).toBe(2);
    expect(rolloutOf(DeployTarget.Ecs)).not.toContain("exported before the script");
  });

  it("asks for the task by what it starts it with, a name of the release and of no other", async () => {
    ecs({});
    const { calls } = await release(DeployTarget.Ecs);
    const names = calls.flatMap((call) => /--started-by (\S+)/.exec(call)?.[1] ?? []);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^[\w/-]{1,128}$/);
    const list = calls.find((call) => call.includes("list-tasks")) ?? "";
    // ECS refuses a second filter beside --started-by
    expect(list).not.toMatch(/--family|--desired-status/);
    const other = generateDeployment(QUICK, {
      ...REQUEST,
      target: DeployTarget.Ecs,
      image: "registry/orders:next",
    }).files.find(({ path }) => path === "ROLLOUT.md")?.content;
    expect(other).toContain("--started-by");
    expect(other).not.toContain(names[0]);
  });

  it("a task ECS no longer knows ends it", async () => {
    ecs({ status: "echo None" });
    const { code, counted } = await release(DeployTarget.Ecs);
    expect([code, counted("update-service")]).toEqual([1, 0]);
  });
});

describe("#1617: ROLLOUT.md on Cloud Run", () => {
  it.each([
    ["succeeds", "", 0, 2],
    ["fails", 'case "$*" in *execute*) exit 1 ;; esac', 1, 0],
  ])("a job that %s", async (_name, body, code, replaced) => {
    stub("gcloud", body);
    const done = await release(DeployTarget.CloudRun);
    expect([done.code, done.counted("services replace")]).toEqual([code, replaced]);
    expect(done.counted("jobs execute")).toBe(1);
  });
});

it.each([
  [
    DeployTarget.Kubernetes,
    "kubectl scale deployment/orders-app-worker --replicas=0",
    "paused-replicas=0",
  ],
  [DeployTarget.CloudRun, "gcloud run services update orders-app-worker", "--scaling=0"],
  [
    DeployTarget.Ecs,
    "--service orders-app-worker --desired-count 0",
    "aws ecs wait services-stable",
  ],
])(
  "%s: how the old instances are stopped, and that their leases end a minute later",
  (target, stop, more) => {
    const text = rolloutOf(target);
    expect(text).toContain("Give every release a tag or");
    const after = text.slice(text.indexOf("db.stop-required"));
    for (const part of [stop, more, "60 s", "--online-only"]) expect(after).toContain(part);
    for (const store of ["@agboss/postgres", "@agboss/mysql", "@agboss/mongodb"])
      expect(text).toContain(store);
  },
);
