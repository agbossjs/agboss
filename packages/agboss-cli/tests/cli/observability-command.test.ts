/**
 * #1612 AC3, AC4 — what `agboss observability generate | check` print and answer, to the word: the line of each file,
 * the conflict of a file that differs (one or several), its hint and the command that fixes it (with the datasource
 * when one was given), the problem the check fails with when there are several, and its details.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ARTIFACT_FILES } from "../../src/observability/artifacts.js";
import { agboss, envelope } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = ["--application", "src/desk.application.ts"];
const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-observability-command-"));
const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

interface Failure {
  readonly ok: boolean;
  readonly error?: {
    code: string;
    exitCode: number;
    message: string;
    hint?: string;
    nextCommand?: string;
    details?: { problems: { code: string; file: string }[] };
  };
  readonly result?: { dir: string; files?: string[]; written?: string[]; problems?: unknown[] };
}

describe("#1612 AC3: agboss observability generate, as it is told", () => {
  it("each file has its line: wrote, then unchanged; the result names the folder, the files and the ones written", async () => {
    const out = dirOf();

    const first = await agboss(
      ["observability", "generate", "--out-dir", out, ...DESK],
      FLOW_PATTERNS,
    );
    const firstJson = await agboss(
      ["observability", "generate", "--out-dir", join(out, "again"), "--json", ...DESK],
      FLOW_PATTERNS,
    );
    rmSync(join(out, "prometheus-rules.yaml"));
    const second = await agboss(
      ["observability", "generate", "--out-dir", out, ...DESK],
      FLOW_PATTERNS,
    );
    const json = await agboss(
      ["observability", "generate", "--out-dir", out, "--json", ...DESK],
      FLOW_PATTERNS,
    );

    expect(envelope(firstJson).created).toEqual(
      ARTIFACT_FILES.map((file) => join(out, "again", file)),
    );
    expect(lines(first.stdout)).toEqual(ARTIFACT_FILES.map((file) => `wrote ${join(out, file)}`));
    expect(lines(second.stdout)).toEqual([
      `unchanged ${join(out, "otel-collector.yaml")}`,
      `wrote ${join(out, "prometheus-rules.yaml")}`,
      `unchanged ${join(out, "grafana-dashboard.json")}`,
    ]);
    expect(envelope(json).created).toEqual([]);
    expect(envelope(json).result).toEqual({
      dir: out,
      files: [...ARTIFACT_FILES],
      written: [],
    });
  });

  it("a file that differs is named with its folder and what to do; two are named together; --force writes only the ones that differ", async () => {
    const out = dirOf();
    await agboss(["observability", "generate", "--out-dir", out, ...DESK], FLOW_PATTERNS);
    writeFileSync(join(out, "prometheus-rules.yaml"), "groups: []\n");

    const one = JSON.parse(
      (
        await agboss(
          ["observability", "generate", "--out-dir", out, "--json", ...DESK],
          FLOW_PATTERNS,
        )
      ).stdout,
    ) as Failure;
    writeFileSync(join(out, "otel-collector.yaml"), "receivers: {}\n");
    const two = JSON.parse(
      (
        await agboss(
          [
            "observability",
            "generate",
            "--out-dir",
            out,
            "--prometheus-datasource",
            "prom-7",
            "--json",
            ...DESK,
          ],
          FLOW_PATTERNS,
        )
      ).stdout,
    ) as Failure;
    const forced = await agboss(
      ["observability", "generate", "--out-dir", out, "--force", "--json", ...DESK],
      FLOW_PATTERNS,
    );

    expect(one.error).toMatchObject({
      code: "observability.output-exists",
      exitCode: 4,
      message: `prometheus-rules.yaml exists in ${out} and differ from what is generated`,
      hint: "--force overwrites them",
      nextCommand: `agboss observability generate --out-dir ${out} --force`,
    });
    expect(two.error).toMatchObject({
      message: `otel-collector.yaml, prometheus-rules.yaml, grafana-dashboard.json exist in ${out} and differ from what is generated`,
      nextCommand: `agboss observability generate --out-dir ${out} --force --prometheus-datasource prom-7`,
    });
    expect(envelope(forced).result).toMatchObject({
      written: ["otel-collector.yaml", "prometheus-rules.yaml"],
    });
    expect(readFileSync(join(out, "otel-collector.yaml"), "utf8")).toContain("filter/agboss");
  });

  it("a folder that does not exist yet is made, with its parents", async () => {
    const out = join(dirOf(), "deep", "er");

    const call = await agboss(
      ["observability", "generate", "--out-dir", out, ...DESK],
      FLOW_PATTERNS,
    );

    expect(call.code).toBe(0);
    expect(readFileSync(join(out, "grafana-dashboard.json"), "utf8")).toContain("desk-workflow");
  });

  it("a relative --out-dir is the working folder's, and said as given", async () => {
    const call = await agboss(
      [
        "observability",
        "generate",
        "--out-dir",
        "artifacts",
        "--json",
        "--application",
        "src/desk.application.ts",
      ],
      FLOW_PATTERNS,
    );
    rmSync(join(FLOW_PATTERNS, "artifacts"), { recursive: true, force: true });

    expect(envelope(call).result).toMatchObject({ dir: "artifacts" });
  });
});

describe("#1612 AC4: agboss observability check, as it is told", () => {
  let dir = "";
  beforeAll(async () => {
    dir = dirOf();
    await agboss(["observability", "generate", "--out-dir", dir, ...DESK], FLOW_PATTERNS);
  }, 60_000);

  const checked = (...extra: string[]) =>
    agboss(["observability", "check", "--dir", dir, ...extra, ...DESK], FLOW_PATTERNS);
  const edit = (file: string, change: (text: string) => string): (() => void) => {
    const path = join(dir, file);
    const original = readFileSync(path, "utf8");
    writeFileSync(path, change(original));
    return () => {
      writeFileSync(path, original);
    };
  };

  it("matching artifacts are said so, with the folder as given, and the result has no problem", async () => {
    const text = await checked();
    const json = await checked("--json");

    expect(text.code).toBe(0);
    expect(lines(text.stdout)).toEqual([`the artifacts in ${dir} match the application`]);
    expect(envelope(json).result).toEqual({ dir, problems: [] });
  });

  it("every problem is a line `[code] message`; the failure is the first by its kind: a missing file, then a summed gauge, then a drift", async () => {
    const restoreCollector = edit("otel-collector.yaml", (text) =>
      text.replace(/ *- agboss\.instance\.models\.calls\n/, ""),
    );
    const restoreRules = edit("prometheus-rules.yaml", (text) =>
      text.replace(
        "max(agboss_cluster_pauses_notices_dead)",
        "sum(agboss_cluster_pauses_notices_dead)",
      ),
    );
    const summed = JSON.parse((await checked("--json")).stdout) as Failure;
    const text = await checked();
    const path = join(dir, "grafana-dashboard.json");
    const dashboard = readFileSync(path, "utf8");
    rmSync(path);
    const missing = JSON.parse((await checked("--json")).stdout) as Failure;
    writeFileSync(path, dashboard);
    restoreRules();
    const drift = JSON.parse((await checked("--json")).stdout) as Failure;
    restoreCollector();

    expect(summed.error).toMatchObject({
      code: "observability.invalid-cluster-aggregation",
      exitCode: 3,
      nextCommand: `agboss observability generate --out-dir ${dir} --force`,
      details: {
        problems: [
          { code: "observability.artifact-drift", file: "otel-collector.yaml" },
          { code: "observability.invalid-cluster-aggregation", file: "prometheus-rules.yaml" },
          { code: "observability.artifact-drift", file: "prometheus-rules.yaml" },
        ],
      },
    });
    expect(missing.error?.code).toBe("observability.artifact-missing");
    expect(missing.error?.message).toBe("grafana-dashboard.json is missing");
    expect(drift.error?.code).toBe("observability.artifact-drift");
    expect(drift.error?.message).toBe(
      "otel-collector.yaml is out of date (missing: agboss.instance.models.calls)",
    );
    expect(text.stdout).toContain(
      "[observability.artifact-drift] otel-collector.yaml is out of date (missing: agboss.instance.models.calls)",
    );
    expect(text.stdout).toContain(
      "[observability.invalid-cluster-aggregation] prometheus-rules.yaml:",
    );
  });

  it("the fix names the datasource the check was given", async () => {
    const restore = edit("prometheus-rules.yaml", (text) => text.replace("> 900", "> 9000"));

    const call = JSON.parse(
      (await checked("--prometheus-datasource", "prom-3", "--json")).stdout,
    ) as Failure;

    restore();
    expect(call.error?.nextCommand).toBe(
      `agboss observability generate --out-dir ${dir} --force --prometheus-datasource prom-3`,
    );
  });
});

describe("#1612 AC3: the profile reaches the application", () => {
  it("an unknown profile is refused, as `check` refuses it", async () => {
    const call = await agboss(
      ["observability", "generate", "--out-dir", dirOf(), "--profile", "nope", "--json", ...DESK],
      FLOW_PATTERNS,
    );

    expect(call.code).toBe(3);
    expect(call.stdout).toContain("nope");
  });
});
