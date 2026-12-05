import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HoldoutRefusal, HoldoutUnavailableError, type PassRate } from "@agboss/core/internal";
import { applicationPathOf } from "../cli/application-path.js";
import { textOption, type CommandContext, type OptionValues } from "../cli/context.js";
import { declaredEnvOf } from "./holdout-hidden-declared.js";
import { childEnvOf, refusedOf } from "./holdout-hidden-env.js";
import type { HiddenRunner } from "./holdout-seam.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * The hidden run of the eval stage (#1468, AC2): the suite's judges on the hidden cases, and only a count comes out. It is made
 * here, not by convention. The evaluation runs in a child process (`holdout-child.ts`) that loads the application and the suite
 * itself, so nothing the parent built — an exporter's singleton, a tracer, a logger — is in it; its environment is an allow-list
 * (the fixed infrastructure names and the model-provider variables the suite's components declare, `declaredEnvOf`; the off-switches
 * of the tracers win over both), its cwd, HOME and TMPDIR a private folder (0700) removed whatever happens, its stdout and stderr discarded, the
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
  // the folder is made private (0700) by `mkdtemp`, whatever the umask
  const scratch = mkdtempSync(join(tmpdir(), "agboss-hidden-"));
  const before = places.map(listingOf);
  const outcome = await Promise.resolve()
    .then(() => work(scratch))
    .then(
      (value) => ({ value }),
      () => undefined,
    );
  let isLeft: boolean;
  try {
    isLeft = removeLeft(places, before);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (isLeft || outcome === undefined)
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  return outcome.value;
}

/** A hung child is killed: the run is refused, the query stays spent. */
export const HIDDEN_RUN_TIMEOUT_MS = 30 * 60_000;

/** What starts the child: its entry and the arguments and extra environment a test adds (tsx and a tsconfig of paths). */
export interface HiddenChild {
  readonly entry?: string;
  readonly execArgv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** How a process is started: node's own; a test hands in one that fails to start. */
  readonly spawn?: typeof spawn;
  /** The model-provider variables the suite declares: read from the application; a test whose application is none hands in the names. */
  readonly declared?: (context: CommandContext, suite: string) => Promise<readonly string[]>;
}

/** The child's entry: the compiled one beside this module, else (run from source) the source one under tsx. */
export function entryOf(
  child: HiddenChild,
  exists: (file: string) => boolean = existsSync,
): { readonly file: string; readonly argv: readonly string[] } {
  if (child.entry !== undefined) return { file: child.entry, argv: child.execArgv ?? [] };
  const compiled = fileURLToPath(new URL("./holdout-child.js", import.meta.url));
  if (exists(compiled)) return { file: compiled, argv: child.execArgv ?? [] };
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

/** The one refusal of a hidden run: whatever went wrong, the gate is told the run failed, nothing more. */
const runFailed = (): HoldoutUnavailableError =>
  new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });

/** The pass rate the child wrote on its pipe; a refusal for anything else. */
export function rateOf(text: string, total: number): PassRate {
  const read = JSON.parse(text) as Partial<PassRate>;
  const isCount = (value: unknown): value is number =>
    Number.isInteger(value) && Number(value) >= 0;
  if (!isCount(read.passed) || !isCount(read.total) || read.total !== total || read.passed > total)
    throw runFailed();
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
    const run = (child.spawn ?? spawn)(process.execPath, [...argv, file], {
      cwd: scratch,
      env: { ...env, ...child.env },
      stdio: ["pipe", "ignore", "ignore", "pipe"],
      timeout: child.timeoutMs ?? HIDDEN_RUN_TIMEOUT_MS,
    });
    let out = "";
    // Stryker disable next-line OptionalChaining: descriptor 3 is a pipe by the stdio option above, never null
    run.stdio[3]?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const refuse = (): void => {
      fail(runFailed());
    };
    run.on("error", refuse);
    run.on("close", (code) => {
      if (code !== 0) {
        refuse();
        return;
      }
      try {
        done(rateOf(out, total));
      } catch {
        refuse();
      }
    });
    // Stryker disable next-line OptionalChaining: stdin is a pipe by the stdio option above, never null
    run.stdin?.on("error", () => undefined);
    // Stryker disable next-line OptionalChaining: stdin is a pipe by the stdio option above, never null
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
      return await withoutTrace(places, async (scratch) => {
        const declared = await (child.declared ?? declaredEnvOf)(context, suite);
        for (const name of refusedOf(declared))
          context.warn(
            `hidden run: ${name} is declared by a model provider and is not passed to the child — it changes how a process runs`,
          );
        return runChild(
          child,
          JSON.stringify({ values: { ...values, application }, suite, cases }),
          scratch,
          childEnvOf(context.io.trustedEnv ?? context.io.env, scratch, declared),
          cases.length,
        );
      });
    } catch {
      throw runFailed();
    }
  };
}

/** The hidden runner the gate's holdout seam is given: a count of passes, and no trace of the cases anywhere. */
export const hiddenRunner: HiddenRunner = hiddenRunnerOf();
