import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HoldoutRefusal, HoldoutUnavailableError, type PassRate } from "@agboss/core/internal";
import { applicationPathOf } from "../cli/application-path.js";
import { textOption, type OptionValues } from "../cli/context.js";
import type { HiddenRunner } from "./holdout-seam.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * The hidden run of the eval stage (#1468, AC2): the suite's judges on the hidden cases, and only a count comes out. It is made
 * here, not by convention. The evaluation runs in a child process (`holdout-child.ts`) that loads the application and the suite
 * itself, so nothing the parent built — an exporter's singleton, a tracer, a logger — is in it; its environment is an allow-list
 * (`CHILD_ENV`), its cwd, HOME and TMPDIR a private folder (0700) removed whatever happens, its stdout and stderr discarded, the
 * cases handed in on stdin and the pass rate taken back on a pipe. The parent lists the project tree before and after as a second
 * line of defence: a new or changed path is removed and the run refused (`eval.holdout-unavailable`, `run-failed`), whether the
 * child succeeded or not.
 */

/** The options the hidden run takes from the stage: where the project is, how it runs and what is left of the limits. */
const TAKEN = ["application", "project", "profile", "mode", "max-spend", "max-tokens"] as const;

/** The options of the run, and nothing else. */
export function hiddenValuesOf(values: OptionValues): OptionValues {
  return Object.fromEntries(
    TAKEN.flatMap((name) => {
      const given = textOption(values, name);
      return given === undefined ? [] : [[name, given]];
    }),
  );
}

/**
 * The only variables the child gets from the parent's environment, named one by one: how to find a program and to reach a model
 * (the keys and endpoints of the model providers, a proxy, the certificates). HOME, TMPDIR and the working directory are the
 * private folder's. Nothing else passes — no `NODE_OPTIONS`, no tracer, no exporter, no log sink, whatever its name.
 */
export const CHILD_ENV: readonly string[] = [
  "PATH",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "OPEN_ROUTER_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
];

/** The environment of the child: the named variables the parent has, and the private folder as HOME and TMPDIR. */
export function childEnvOf(env: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv {
  const taken = Object.fromEntries(
    CHILD_ENV.flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...taken, HOME: scratch, TMPDIR: scratch };
}

/** Folders no listing reads: installed packages and git's object store, which no run of a suite writes a case into. */
const SKIPPED = new Set(["node_modules", ".git"]);

/** Every path under `dir` with its size and time: what a run left there shows as a difference. */
export function listingOf(dir: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(dir)) return found;
  const walk = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      // a folder's own time moves with every file in it: only its children say what changed, and a folder that was there stays
      found.set(
        join(prefix, entry.name),
        entry.isDirectory()
          ? "folder"
          : `${String(lstatSync(path).size)}:${String(lstatSync(path).mtimeMs)}`,
      );
      if (entry.isDirectory()) walk(path, join(prefix, entry.name));
    }
  };
  walk(dir, "");
  return found;
}

/** The paths of `after` that are not in `before` or are not what they were. */
export function changedPathsOf(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): readonly string[] {
  return [...after].filter(([path, state]) => before.get(path) !== state).map(([path]) => path);
}

/** Takes away from `places` whatever is new or changed there since `before`; whether anything was. */
function removeLeft(
  places: readonly string[],
  before: readonly ReadonlyMap<string, string>[],
): boolean {
  let isLeft = false;
  for (const [index, place] of places.entries()) {
    for (const path of changedPathsOf(before[index] ?? new Map(), listingOf(place))) {
      isLeft = true;
      rmSync(join(place, path), { recursive: true, force: true });
    }
  }
  return isLeft;
}

/**
 * Runs `work` with a private folder (mode 0700, removed whatever happens). What it leaves in any of `places` — new or changed,
 * whether `work` returned or threw — is removed and the run is refused (`eval.holdout-unavailable`, `run-failed`).
 */
export async function withoutTrace<T>(
  places: readonly string[],
  work: (scratch: string) => Promise<T>,
): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "agboss-hidden-"));
  chmodSync(scratch, 0o700);
  const before = places.map(listingOf);
  let result: T | undefined;
  let failed = false;
  try {
    result = await work(scratch);
  } catch {
    failed = true;
  } finally {
    if (removeLeft(places, before)) failed = true;
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failed || result === undefined) throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  return result;
}

/** A hung child is killed: the run is refused, the query stays spent. */
export const HIDDEN_RUN_TIMEOUT_MS = 30 * 60_000;

/** What starts the child: its entry and the arguments and extra environment a test adds (tsx and a tsconfig of paths). */
export interface HiddenChild {
  readonly entry?: string;
  readonly execArgv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** The child's entry: the compiled one beside this module, else (run from source) the source one under tsx. */
function entryOf(child: HiddenChild): { readonly file: string; readonly argv: readonly string[] } {
  if (child.entry !== undefined) return { file: child.entry, argv: child.execArgv ?? [] };
  const compiled = fileURLToPath(new URL("./holdout-child.js", import.meta.url));
  if (existsSync(compiled)) return { file: compiled, argv: child.execArgv ?? [] };
  return {
    file: fileURLToPath(new URL("./holdout-child.ts", import.meta.url)),
    // by its own location: the child's cwd is a private folder, where `tsx` would not be found
    argv: [
      "--import",
      pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
      ...(child.execArgv ?? []),
    ],
  };
}

/** The pass rate the child wrote on its pipe; a refusal for anything else. */
function rateOf(text: string, total: number): PassRate {
  const read = JSON.parse(text) as Partial<PassRate>;
  const isCount = (value: unknown): value is number =>
    Number.isInteger(value) && Number(value) >= 0;
  if (!isCount(read.passed) || !isCount(read.total) || read.total !== total || read.passed > total)
    throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  return { passed: read.passed, total: read.total };
}

/** Runs the child on the request and takes its pass rate; its stdout and stderr go nowhere. */
function runChild(
  child: HiddenChild,
  request: string,
  scratch: string,
  env: NodeJS.ProcessEnv,
  total: number,
): Promise<PassRate> {
  const { file, argv } = entryOf(child);
  return new Promise((done, fail) => {
    const run = spawn(process.execPath, [...argv, file], {
      cwd: scratch,
      env: { ...env, ...child.env },
      stdio: ["pipe", "ignore", "ignore", "pipe"],
      timeout: child.timeoutMs ?? HIDDEN_RUN_TIMEOUT_MS,
    });
    let out = "";
    run.stdio[3]?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    run.on("error", fail);
    run.on("close", (code) => {
      try {
        if (code !== 0) throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
        done(rateOf(out, total));
      } catch (error) {
        fail(
          error instanceof Error ? error : new HoldoutUnavailableError(HoldoutRefusal.RunFailed),
        );
      }
    });
    run.stdin?.on("error", () => undefined);
    run.stdin?.end(request);
  });
}

/** The hidden runner of the gate's holdout seam, with the child it starts. */
export function hiddenRunnerOf(child: HiddenChild = {}): HiddenRunner {
  return async (context, suite, cases) => {
    const values = hiddenValuesOf(context.values);
    const places = [
      ...new Set([rootOf(context, applicationPathOf(context).file), resolve(context.io.cwd)]),
    ];
    const application = applicationPathOf(context).file;
    try {
      return await withoutTrace(places, (scratch) =>
        runChild(
          child,
          JSON.stringify({ values: { ...values, application }, suite, cases }),
          scratch,
          childEnvOf(context.io.trustedEnv ?? context.io.env, scratch),
          cases.length,
        ),
      );
    } catch {
      throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
    }
  };
}

/** The hidden runner the gate's holdout seam is given: a count of passes, and no trace of the cases anywhere. */
export const hiddenRunner: HiddenRunner = hiddenRunnerOf();
