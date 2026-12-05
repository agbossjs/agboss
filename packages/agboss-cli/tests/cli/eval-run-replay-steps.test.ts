/**
 * #863, decision 142: `agboss eval run --replay-unchanged` on a suite of a workflow replays its agents' steps — what the CLI
 * builds for it (a manifest of every agent and model router of the workflow, the case's surface) is enough for a second run of the
 * same case to take the step from `.agboss/eval-cache/`, and a change of the agent's prompt is a step run live, named.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Replay {
  readonly steps: { replayed: number; live: number };
  readonly decisions: readonly {
    kind: string;
    node?: string;
    outcome: string;
    reason?: string;
    invalidations?: string[];
  }[];
}

/** A copy of the fixture project (a workflow suite of one agent), outside the repository. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-replay-steps-"));
  roots.push(root);
  cpSync(SOURCE, root, { recursive: true });
  // a project with no lockfile cannot say what its dependencies are: nothing of it is replayed
  writeFileSync(join(root, "package-lock.json"), '{ "lockfileVersion": 3, "packages": {} }\n');
  const app = join(root, "desk.application.ts");
  writeFileSync(
    app,
    readFileSync(app, "utf8").replaceAll(
      "../../../../../agboss/tests/flow/fixtures/",
      FRAMEWORK_FIXTURES,
    ),
  );
  return root;
}

/** One run of the project's steady suite, as a person's own run on a terminal. */
async function runOf(root: string): Promise<Replay> {
  const call = await agboss(
    [
      "eval",
      "run",
      "--suite",
      "steady-eval-suite",
      "--replay-unchanged",
      "--json",
      "--application",
      join(root, "desk.application.ts"),
      "--trigger",
      "local",
    ],
    root,
    {},
    true,
  );
  expect(call.code, call.stderr).toBe(0);
  const { replay } =
    (envelope(call).result as { replay?: Replay }).replay === undefined
      ? { replay: (envelope(call).result as { suites?: { replay: Replay }[] }).suites?.[0]?.replay }
      : { replay: (envelope(call).result as { replay: Replay }).replay };
  if (replay === undefined) throw new Error("the run says nothing of the replay cache");
  return replay;
}

describe("eval run --replay-unchanged on a workflow suite", () => {
  it("the first run is live and records the step; the second takes it from .agboss/eval-cache/", async () => {
    const root = project();

    const first = await runOf(root);
    const second = await runOf(root);

    expect(first.steps).toEqual({ replayed: 0, live: 1 });
    expect(second.steps).toEqual({ replayed: 1, live: 0 });
    expect(second.decisions).toMatchObject([
      { kind: "step", node: "lookup-agent", outcome: "replayed" },
    ]);
    expect(
      readdirSync(join(root, ".agboss", "eval-cache")).filter((name) =>
        name.startsWith("replay-step-"),
      ),
    ).toHaveLength(1);
  });

  it("an edited prompt of the agent is a step run live, and the reason names it", async () => {
    const root = project();
    await runOf(root);
    const application = join(root, "desk.application.ts");
    writeFileSync(
      application,
      readFileSync(application, "utf8").replace(
        "Look the order up.",
        "Look the order up, briefly.",
      ),
    );

    const second = await runOf(root);

    expect(second.steps).toEqual({ replayed: 0, live: 1 });
    expect(second.decisions[0]).toMatchObject({ outcome: "live", reason: "manifest" });
    expect(second.decisions[0]?.invalidations?.join(" ")).toContain("lookup-agent");
  });
});
