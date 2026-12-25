/**
 * #1626: an option a command declares does something. `holds cancel --thread X` parsed its option and called the application without
 * it, so it cancelled every held execution of the tenant. Every option of every operator command is given here once, and what the
 * application was called with says whether it arrived — under the name the application reads. An option that stays in the CLI is
 * listed with the reason; one in neither list fails.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import { REMOTE_OPTIONS } from "../../src/cli/operator-option-specs.js";
import { agboss, fixture } from "./agboss.js";
import {
  ERASE,
  EXECUTIONS,
  HOLDS,
  PAUSES,
  REST,
  SCHEDULES,
  THREADS,
  type Reach,
} from "./option-reach.js";

const calls = vi.hoisted((): [string, ...unknown[]][] => []);

vi.mock("@agboss/core/internal", async (original) => {
  /** An application that notes each call and refuses it: what it was called with is all that is asked. */
  const app = new Proxy(
    {},
    {
      get: (_target, name) => {
        if (name === "then") return undefined;
        if (name === "close") return () => Promise.resolve();
        // the application's context: it is asked for at once, and is no call of the application
        if (name === "resolve") return () => ({});
        return (...args: unknown[]) => {
          calls.push([String(name), ...args]);
          // a change of a schedule looks it up first
          if (name === "listSchedules" && args.length === 0)
            return Promise.resolve([
              { name: "s-1", tenantId: "default", enabled: true, isErased: false },
            ]);
          return name === "erasureStatus"
            ? Promise.resolve({ jobId: args[0], status: "Blocked" })
            : Promise.reject(new Error("noted"));
        };
      },
    },
  );
  const opened =
    (name: string, value: unknown) =>
    (_application: unknown, ...options: unknown[]) => {
      calls.push([name, ...options]);
      return Promise.resolve(value);
    };
  const nothing = { isKept: true, isRecorded: true, close: () => Promise.resolve() };
  return {
    ...(await original<typeof import("@agboss/core/internal")>()),
    createAppWith: opened("open", app),
    builtApplicationOf: opened("open", { app }),
    openExecutionHistory: opened("open", nothing),
    openExecutionStream: opened("open", {
      ...nothing,
      watchExecution: (...args: unknown[]) => {
        calls.push(["watchExecution", ...args]);
        return [];
      },
    }),
    historyRecordsOf: (_history: unknown, query: unknown) => {
      calls.push(["historyRecordsOf", query]);
      return [];
    },
    computeStartExpectations: (_samples: unknown, query: unknown) => {
      calls.push(["computeStartExpectations", query]);
      return [];
    },
  };
});

/** `key=value` of every value in what was called, however deep; the environment is not looked at. */
function pairsOf(value: unknown, key = ""): readonly string[] {
  if (Array.isArray(value)) return value.flatMap((item: unknown) => pairsOf(item, key));
  if (value instanceof Date) return [`${key}=${value.toISOString()}`];
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([name, item]) =>
      name === "processEnv" ? [] : pairsOf(item, name),
    );
  return [`${key}=${typeof value === "function" ? "function" : String(value)}`];
}

const CWD = mkdtempSync(join(tmpdir(), "agboss-option-reach-"));

async function reachedBy(argv: readonly string[]): Promise<readonly string[]> {
  calls.length = 0;
  const { stderr } = await agboss(
    [...argv, "--application", fixture("cli/stream/stream.workflow.ts")],
    CWD,
  );
  expect(calls, `${argv.join(" ")}: ${stderr}`).not.toEqual([]);
  return calls.flatMap(([name, ...args]) => [`call=${name}`, ...pairsOf(args)]);
}

/** Where the application is, and the token for it: no option of the call. */
const REMOTE: ReadonlySet<string> = new Set(REMOTE_OPTIONS.map((option) => option.name));

const TABLE: Readonly<Record<string, Reach>> = {
  ...HOLDS,
  ...SCHEDULES,
  ...PAUSES,
  ...THREADS,
  ...EXECUTIONS,
  ...ERASE,
  ...REST,
};

/** The commands that act on a running application's executions, by their full name. */
const OPERATOR = [
  "holds",
  "schedules",
  "pauses",
  "threads",
  "executions",
  "erase",
  "snapshots",
  "steer",
];
const declared = OPERATOR.flatMap((name) => {
  const spec = COMMANDS[name];
  if (spec === undefined) throw new Error(`no command ${name}`);
  return spec.subcommands === undefined
    ? [[name, spec] as const]
    : Object.entries(spec.subcommands).map(([sub, leaf]) => [`${name} ${sub}`, leaf] as const);
});

beforeEach(() => {
  calls.length = 0;
});

describe("#1626: every option an operator command declares reaches the application", () => {
  it("each command is in the table with all of its options, and no other", () => {
    expect(Object.keys(TABLE).sort()).toEqual(declared.map(([name]) => name).sort());
    for (const [name, spec] of declared) {
      const { reaches, stays } = TABLE[name] ?? { reaches: {}, stays: {} };
      expect([...Object.keys(reaches), ...Object.keys(stays), "application"].sort(), name).toEqual(
        spec.options
          .map((option) => option.name)
          .filter((option) => !REMOTE.has(option))
          .sort(),
      );
    }
  });

  it.each(Object.entries(TABLE))("agboss %s", async (command, { base, reaches }) => {
    const words = [...command.split(" "), ...base];
    const before = await reachedBy(words);
    for (const [option, { given, pair, instead }] of Object.entries(reaches)) {
      const flag = `--${option}`;
      // an option the command cannot do without is in `base`; every other one is what makes the difference
      if (base.includes(flag)) {
        expect(before, flag).toContain(pair);
        continue;
      }
      expect(before, `${flag} is not given yet`).not.toContain(pair);
      const argv = [...command.split(" "), ...(instead ?? base), flag, ...given];
      expect(await reachedBy(argv), flag).toContain(pair);
    }
  });
});
