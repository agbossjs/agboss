import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  listOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";

/**
 * `agboss eval find-provenance` (#1471, #1453 decision 61): which files of the project — eval cases and drafts promoted
 * from production executions — name an execution, a thread or a tenant an erasure reached. The runtime never
 * touches git: the erasure's report and its `--provenance-manifest-out` file say what was erased, and this command
 * reads them (or the ids given) and looks through the project's tracked files. It prints file, line and the opaque
 * id it found — never a line's text. A promoted case holds synthetic surrogates, not the person's data (#885): this is
 * about the case's reference to the erased execution, which the project then decides to keep or drop.
 */

const COMMAND = "eval find-provenance";
const TEXT = /\.(?:[cm]?[jt]sx?|json|jsonl|ya?ml|md)$/u;
const SKIPPED = new Set(["node_modules", ".git", "dist", "coverage"]);
const LARGEST = 5_000_000;
/** What delimits an id in a source or a data file: an id is matched as a whole token. */
const TOKEN = /[^\s"'`,;()[\]{}<>=:]+/gu;

/** What the project is searched for. */
interface Needles {
  readonly executions: ReadonlySet<string>;
  readonly threads: ReadonlySet<string>;
  readonly tenants: ReadonlySet<string>;
}

/** One place a file names what an erasure reached. */
export interface ProvenanceMatch {
  readonly file: string;
  readonly line: number;
  readonly kind: "execution" | "thread" | "tenant";
  readonly id: string;
}

function manifestOf(path: string): { executions: string[]; threads: string[] } {
  const found = { executions: [] as string[], threads: [] as string[] };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new CliError(
        "language",
        "erase.manifest-invalid",
        `${path} is not a provenance manifest: a line is no JSON`,
      );
    }
    const kind = (entry as { kind?: unknown }).kind;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || (kind !== "execution" && kind !== "thread"))
      throw new CliError(
        "language",
        "erase.manifest-invalid",
        `${path} is not a provenance manifest: a line has no kind and id`,
      );
    (kind === "execution" ? found.executions : found.threads).push(id);
  }
  return found;
}

function needlesOf(context: CommandContext): Needles {
  const { values } = context;
  const executions = new Set(listOption(values, "execution").flatMap((one) => one.split(",")));
  const threads = new Set(listOption(values, "thread").flatMap((one) => one.split(",")));
  const tenants = new Set(listOption(values, "tenant"));
  const from = textOption(values, "from-file");
  if (from !== undefined) {
    const manifest = manifestOf(resolve(context.io.cwd, from));
    for (const id of manifest.executions) executions.add(id);
    for (const id of manifest.threads) threads.add(id);
  }
  for (const set of [executions, threads, tenants]) set.delete("");
  if (executions.size + threads.size + tenants.size === 0)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "agboss eval find-provenance needs --execution <ids>, --thread <ids>, --tenant <id> or --from-file <manifest.jsonl>",
    );
  return { executions, threads, tenants };
}

/** The project's tracked files (`git ls-files`), or every file under it when it is no git checkout. */
function filesOf(root: string): string[] {
  try {
    const listed = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return listed.split("\0").filter((name) => name !== "");
  } catch {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIPPED.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else found.push(relative(root, path));
      }
    };
    walk(root);
    return found;
  }
}

const tenantPattern = (tenants: ReadonlySet<string>): RegExp | undefined =>
  tenants.size === 0
    ? undefined
    : new RegExp(
        `["']?tenantId["']?\\s*:\\s*["'](${[...tenants].map((one) => one.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})["']`,
        "u",
      );

/** What one file names of the needles. */
function matchesIn(file: string, text: string, needles: Needles): ProvenanceMatch[] {
  const found: ProvenanceMatch[] = [];
  const tenant = tenantPattern(needles.tenants);
  text.split("\n").forEach((line, at) => {
    for (const token of line.match(TOKEN) ?? []) {
      if (needles.executions.has(token))
        found.push({ file, line: at + 1, kind: "execution", id: token });
      if (needles.threads.has(token)) found.push({ file, line: at + 1, kind: "thread", id: token });
    }
    const hit = tenant?.exec(line)?.[1];
    if (hit !== undefined) found.push({ file, line: at + 1, kind: "tenant", id: hit });
  });
  return found;
}

/** `agboss eval find-provenance`. */
export function evalFindProvenanceCommand(context: CommandContext): Promise<CommandOutcome> {
  const needles = needlesOf(context);
  const root = resolve(context.io.cwd, textOption(context.values, "project") ?? ".");
  const matches: ProvenanceMatch[] = [];
  let scanned = 0;
  for (const name of filesOf(root)) {
    if (!TEXT.test(name)) continue;
    const path = join(root, name);
    let text: string;
    try {
      if (statSync(path).size > LARGEST) continue;
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    scanned += 1;
    matches.push(...matchesIn(name, text, needles));
  }
  for (const match of matches)
    context.say(`${match.file}:${String(match.line)} ${match.kind} ${match.id}`);
  context.say(
    matches.length === 0
      ? `no file of the project names what the erasure reached (${String(scanned)} files read)`
      : `${String(matches.length)} place(s) in ${String(new Set(matches.map((one) => one.file)).size)} file(s): a promoted case holds surrogates, not the person's data — decide whether to keep or drop each`,
  );
  return Promise.resolve({ result: { scanned, matches } });
}
