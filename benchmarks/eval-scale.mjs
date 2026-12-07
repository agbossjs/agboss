// `npm run test:benchmark` — the $0 benchmark of the eval replay cache at scale (#863 AC2, #1480 decision 52, spec decision 142).
//
// A workflow of ten agents (three in a line, two in a diamond, five in a line again) on a deterministic model that lives in the
// fixture's own file — no network, no key, no price — and 20 suites of 250 JSONL cases each: 5 000 cases, 50 000 steps and 5 000
// model-judge calls. The suites run once into `.agboss/eval-cache/`; one prompt of the last agent is edited; then
// `agboss eval run --affected --replay-unchanged` runs the 20 affected suites again and must replay more than 80 % of the
// steps and of the judge's calls. It is not in the unit run: it needs a built tree (`npm run build`) and takes minutes.
//
//   SCALE_SUITES=20 SCALE_CASES=250 npm run test:benchmark    (the defaults; smaller numbers make a smoke run)

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "eval-scale-fixture");
const work = join(fixture, ".work");
const cli = join(here, "..", "packages", "agboss-cli", "dist", "cli", "run-cli.js");
const SUITES = Number(process.env.SCALE_SUITES ?? 20);
const CASES = Number(process.env.SCALE_CASES ?? 250);
const THRESHOLD = 0.8;
const LEAF = "Finish the answer.";
const EDITED = "Finish the answer in one sentence.";

if (!existsSync(cli)) {
  console.error("benchmark: the CLI is not built — run `npm run build` first");
  process.exit(2);
}
const { runCli } = await import(pathToFileURL(cli).href);

/** The fixture project, with its 20 suites and their JSONL datasets written (the same bytes every time). */
function prepare() {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "eval-suites"), { recursive: true });
  for (const file of ["package.json", "gates.yaml", "scale.application.ts"])
    cpSync(join(fixture, file), join(work, file));
  // the project's tsconfig is part of what a replay rests on (the compiler options of its code): this one is the repository's own
  writeFileSync(
    join(work, "tsconfig.json"),
    `${JSON.stringify({ extends: "../../../tsconfig.base.json" }, null, 2)}\n`,
  );
  for (let suite = 1; suite <= SUITES; suite += 1) {
    const id = String(suite).padStart(2, "0");
    writeFileSync(
      join(work, "eval-suites", `scale-${id}.eval-suite.ts`),
      `import { EvalSuite } from "@agboss/core/eval";
import { ScaleAnswerJudge, ScaleWorkflowStart } from "../scale.application.js";

// @ts-expect-error -- a project fixture: its types are the ones \`agboss check\` writes beside it, not the framework's own
@EvalSuite({
  name: "scale-${id}-eval-suite",
  description: "Scale suite ${id}",
  start: ScaleWorkflowStart,
  judges: [ScaleAnswerJudge],
  ratchetNoiseFloor: { latency: 1000 },
  casesFrom: "./scale-${id}.cases.jsonl",
})
export class Scale${id}EvalSuite {}
`,
    );
    const lines = [];
    for (let at = 1; at <= CASES; at += 1)
      lines.push(
        JSON.stringify({
          name: `q-${id}-${String(at).padStart(3, "0")}`,
          turns: [{ input: { text: `Question ${id}/${at}: what is ${suite * 1000 + at}?` } }],
        }),
      );
    writeFileSync(join(work, "eval-suites", `scale-${id}.cases.jsonl`), `${lines.join("\n")}\n`);
  }
}

/** One `agboss` call in this process, as a person's own run on a terminal (no key, no network). */
async function agboss(argv) {
  let stdout = "";
  let stderr = "";
  const startedAt = Date.now();
  const code = await runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
    env: {},
    cwd: work,
    stdinIsTTY: true,
  });
  return { code, stdout, stderr, seconds: (Date.now() - startedAt) / 1000 };
}

const RUN = [
  "--application",
  "scale.application.ts",
  "--trigger",
  "local",
  "--skip-judge-gate",
  "--no-baseline",
  "--replay-unchanged",
  "--concurrency",
  "8",
  "--json",
];

/** What a run did with the cache, summed over its suites, and what it spent. */
function totalsOf(call, label) {
  if (call.code !== 0) {
    console.error(`${label}: exit ${String(call.code)}\n${call.stderr.slice(-2000)}`);
    process.exit(1);
  }
  const { suites } = JSON.parse(call.stdout).result;
  const sum = {
    suites: suites.length,
    steps: { replayed: 0, live: 0 },
    judges: { replayed: 0, live: 0 },
    savedUsd: 0,
    cases: 0,
  };
  for (const suite of suites) {
    sum.cases += suite.cases.length;
    sum.steps.replayed += suite.replay.steps.replayed;
    sum.steps.live += suite.replay.steps.live;
    sum.judges.replayed += suite.replay.judges.replayed;
    sum.judges.live += suite.replay.judges.live;
    sum.savedUsd += suite.replay.savedUsd;
  }
  return { ...sum, seconds: call.seconds };
}

const share = (part) => part.replayed / Math.max(1, part.replayed + part.live);

prepare();
console.log(
  `benchmark: ${String(SUITES)} suites x ${String(CASES)} cases = ${String(SUITES * CASES)} cases, 10 agents each`,
);

const cold = totalsOf(await agboss(["eval", "run", "--all", ...RUN]), "cold run");
console.log(
  `cold run   : ${String(cold.steps.live)} steps and ${String(cold.judges.live)} judge calls live, ${cold.seconds.toFixed(0)} s`,
);

// one prompt of the last agent, the leaf of the graph, is edited
const application = join(work, "scale.application.ts");
const source = readFileSync(application, "utf8");
if (!source.includes(LEAF))
  throw new Error("the leaf's prompt is not where the benchmark expects it");
writeFileSync(application, source.replace(LEAF, EDITED));

const warm = totalsOf(await agboss(["eval", "run", "--affected", ...RUN]), "affected run");
const stepShare = share(warm.steps);
const judgeShare = share(warm.judges);
console.log(
  `affected   : ${String(warm.suites)} suites, ${String(warm.steps.replayed)} of ${String(warm.steps.replayed + warm.steps.live)} steps replayed (${(stepShare * 100).toFixed(1)} %), ${String(warm.judges.replayed)} of ${String(warm.judges.replayed + warm.judges.live)} judge calls replayed (${(judgeShare * 100).toFixed(1)} %), $${warm.savedUsd.toFixed(2)} not spent, ${warm.seconds.toFixed(0)} s (cold ${cold.seconds.toFixed(0)} s)`,
);

rmSync(work, { recursive: true, force: true });
const ok = stepShare > THRESHOLD && judgeShare > THRESHOLD && warm.suites === SUITES;
console.log(
  ok
    ? "benchmark: ok — more than 80 % of the steps and of the judge's calls saved"
    : "benchmark: FAILED — the saving is not above 80 %",
);
process.exit(ok ? 0 : 1);
