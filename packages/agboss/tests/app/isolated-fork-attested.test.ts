/**
 * #1758: the process of an `IsolatedWorker` child of a signed build starts attested, against the manifest its parent was checked with,
 * wherever the parent was started and however it found that manifest. Real processes: a build directory is sealed with keys made here, its
 * `main.mjs` is the program and its `app.mjs` the module a fork loads. Its path holds a space, and its entry is a `file:` URL.
 */
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MANIFEST_FILE } from "../../src/manifest/manifest-types.js";
import { startNode, type NodeChild } from "../helpers/process.js";
import type { AttestedProbe } from "./fixtures/isolated-attested.application.js";

const moduleUrl = (name: string): string => new URL(name, import.meta.url).href;
const APPLICATION = moduleUrl("./fixtures/isolated-attested.application.ts");
const PROCESS = moduleUrl("./isolated-attested-process.ts");
/** The processes start in directories of their own, where `tsx` is not found by its name. */
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const TIMEOUT = 90_000;

const made: string[] = [];
const directoryOf = async (prefix: string): Promise<string> => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  made.push(directory);
  return directory;
};
afterAll(async () => {
  for (const directory of made) await rm(directory, { recursive: true, force: true });
});

/** A build directory of the application, not sealed; `entry` is what its `app.mjs` names as the module of a fork. */
async function built(entry: "import.meta.url" | "import.meta.filename"): Promise<string> {
  const directory = await directoryOf("agboss attested ");
  const modules = {
    "app.mjs": `import { attestedApplicationAt } from "${APPLICATION}";
export default attestedApplicationAt(${entry});
`,
    "main.mjs": `import application from "./app.mjs";
import { runAttested } from "${PROCESS}";
await runAttested(application);
`,
  };
  for (const [name, code] of Object.entries(modules))
    await writeFile(path.join(directory, name), code);
  return directory;
}

/** A directory with a program alone: it runs the application of the build in `directory`, and has no manifest. */
async function programOf(directory: string): Promise<string> {
  const program = await directoryOf("agboss-program-");
  await writeFile(
    path.join(program, "main.mjs"),
    `import application from ${JSON.stringify(pathToFileURL(path.join(directory, "app.mjs")).href)};
import { runAttested } from "${PROCESS}";
await runAttested(application);
`,
  );
  return program;
}

const node = (script: string, cwd: string, env: NodeJS.ProcessEnv): NodeChild =>
  startNode(["--import", TSX, script], { cwd, env: { ...process.env, ...env } });

/** Seals `directory` in a process like the ones that check it; what an operator pins. */
async function sealed(directory: string): Promise<NodeJS.ProcessEnv> {
  const outside = await directoryOf("agboss-seal-");
  const script = path.join(outside, "seal.mjs");
  await writeFile(
    script,
    `import application from ${JSON.stringify(pathToFileURL(path.join(directory, "app.mjs")).href)};
import { sealAttested } from "${PROCESS}";
await sealAttested(application, ${JSON.stringify(directory)});
`,
  );
  const child = node(script, outside, { AGBOSS_SQLITE_TEST_PATH: path.join(outside, "x.sqlite") });
  const { pin } = (await child.waitFor(() => true, TIMEOUT)) as { readonly pin: NodeJS.ProcessEnv };
  await child.exited;
  return pin;
}

interface Started {
  readonly child: NodeChild;
  /** What the parent and its forks printed so far. */
  readonly output: () => string;
  /** What each run of the child's step saw. */
  readonly probes: () => Promise<readonly AttestedProbe[]>;
}

/** The program of `directory`, started in `cwd`: its application is up, and nothing is executed yet. */
async function started(directory: string, cwd: string, env: NodeJS.ProcessEnv): Promise<Started> {
  const own = await directoryOf("agboss-run-");
  const probe = path.join(own, "probe.log");
  await writeFile(probe, "");
  const child = node(path.join(directory, "main.mjs"), cwd, {
    AGBOSS_SQLITE_TEST_PATH: path.join(own, "app.sqlite"),
    AGBOSS_ATTESTED_TEST_PROBE: probe,
    ...env,
  });
  let printed = "";
  for (const stream of [child.process.stdout, child.process.stderr])
    stream?.on("data", (chunk: string) => (printed += chunk));
  await child.waitFor((message) => (message as { started?: boolean }).started === true, TIMEOUT);
  return {
    child,
    output: () => printed,
    probes: async () =>
      (await readFile(probe, "utf8"))
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as AttestedProbe),
  };
}

interface Ended {
  readonly status: string;
  /** The parent's readiness report, as JSON. */
  readonly health: string;
  readonly probes: readonly AttestedProbe[];
  /** The build ids the log lines `build … is attested` name, the parent's and its fork's. */
  readonly attested: readonly (string | undefined)[];
  readonly output: string;
}

/** The root workflow run once; a fork that cannot start is forked for again without end, so the first refusal ends the wait. */
async function executed(run: Started): Promise<Ended> {
  const refused = new Promise<never>((_, reject) => {
    const look = (): void => {
      const refusal = /(\[build\.[a-z-]+\]) not attested/u.exec(run.output())?.[1];
      if (refusal !== undefined) reject(new Error(`the fork was refused: ${refusal}`));
    };
    run.child.process.stderr?.on("data", look);
  });
  try {
    run.child.send("go");
    const done = run.child.waitFor(
      (message) => Object.hasOwn(message as object, "status"),
      TIMEOUT,
    );
    const { status, health } = (await Promise.race([done, refused])) as Pick<
      Ended,
      "status" | "health"
    >;
    await run.child.exited;
    const output = run.output();
    const attested = [...output.matchAll(/build (\S+) is attested/gu)].map(([, id]) => id);
    return { status, health, probes: await run.probes(), attested, output };
  } finally {
    run.child.process.kill("SIGKILL");
  }
}

describe("#1758: the process of an isolated child of a signed build", () => {
  let build = "";
  let outside = "";
  let pin: NodeJS.ProcessEnv = {};
  const manifest = (): string => path.join(build, MANIFEST_FILE);
  /** The signers' file is named, the root is not pinned. */
  const unpinned = (): NodeJS.ProcessEnv => ({ AGBOSS_SIGNERS_PATH: pin.AGBOSS_SIGNERS_PATH });

  beforeAll(async () => {
    build = await built("import.meta.url");
    outside = await directoryOf("agboss-outside-");
    pin = await sealed(build);
  }, TIMEOUT);

  const starts: readonly {
    readonly what: string;
    readonly cwd: () => string;
    readonly env: () => NodeJS.ProcessEnv;
    readonly named?: () => string;
  }[] = [
    { what: "pinned, started outside the build", cwd: () => outside, env: () => pin },
    { what: "pinned, started in the build", cwd: () => build, env: () => pin },
    {
      what: "pinned, its manifest named",
      cwd: () => outside,
      env: () => ({ ...pin, AGBOSS_MANIFEST_PATH: manifest() }),
      named: manifest,
    },
    { what: "not pinned, started in the build", cwd: () => build, env: unpinned },
    { what: "not pinned, started outside the build", cwd: () => outside, env: unpinned },
  ];

  it.each(starts)(
    "$what: is attested as its parent is, and the child ends",
    async ({ cwd, env, named }) => {
      const run = await started(build, cwd(), env());
      const { status, health, probes, attested, output } = await executed(run);

      expect(status).toBe("finished");
      expect(probes).toHaveLength(1);
      expect(probes[0]?.pid).not.toBe(run.child.process.pid);
      // the code of the child reads what its parent had, not the path the framework passed
      expect(probes[0]?.manifestPath).toBe(named?.() ?? null);
      expect(attested).toHaveLength(2);
      expect(attested[0]).toMatch(/^[0-9a-f]{16,}$/u);
      expect(attested[1]).toBe(attested[0]);
      expect(health).toContain(String(attested[0]));
      expect(health).not.toContain(MANIFEST_FILE);
      expect(output).not.toContain(MANIFEST_FILE);
    },
    TIMEOUT,
  );

  it(
    "on purpose unattested over a build that differs: its process starts too, with the same warning",
    async () => {
      const copy = await built("import.meta.url");
      const own = await sealed(copy);
      await appendFile(path.join(copy, "main.mjs"), "// changed\n");
      const run = await started(copy, outside, { ...own, AGBOSS_UNATTESTED_START_REASON: "drill" });
      const { status, attested, output } = await executed(run);

      expect(status).toBe("finished");
      expect(attested).toEqual([]);
      const warned = output.match(/started UNATTESTED on purpose: drill — [^"\n]*/gu);
      expect(warned).toHaveLength(2);
      expect(warned?.[1]).toBe(warned?.[0]);
      expect(output).not.toContain(MANIFEST_FILE);
    },
    TIMEOUT,
  );

  it(
    "whose files changed after the parent started: is refused for the files",
    async () => {
      const copy = await built("import.meta.url");
      const run = await started(copy, outside, await sealed(copy));
      await appendFile(path.join(copy, "main.mjs"), "// changed\n");

      await expect(executed(run)).rejects.toThrow("the fork was refused: [build.files-differ]");
      expect(await run.probes()).toEqual([]);
      expect(run.output()).not.toContain(MANIFEST_FILE);
    },
    TIMEOUT,
  );

  it(
    "of a program that found no manifest: starts as its parent did, whatever lies beside the application's module",
    async () => {
      const copy = await built("import.meta.url");
      const own = await sealed(copy);
      await appendFile(path.join(copy, "main.mjs"), "// changed\n");
      const program = await programOf(copy);
      const run = await started(program, program, { AGBOSS_SIGNERS_PATH: own.AGBOSS_SIGNERS_PATH });
      const { status, probes, attested, output } = await executed(run);

      expect([status, probes.length, attested]).toEqual(["finished", 1, []]);
      expect(output).not.toContain(MANIFEST_FILE);
    },
    TIMEOUT,
  );

  it(
    "of a program that found no manifest and pins the signers: there is none, for the program is refused itself",
    async () => {
      const program = await programOf(build);

      await expect(started(program, program, pin)).rejects.toThrow(
        "[build.manifest-missing] not attested",
      );
    },
    TIMEOUT,
  );

  it(
    "without a manifest: runs as before, its entry a plain path",
    async () => {
      const run = await started(await built("import.meta.filename"), outside, {});
      const { status, probes, attested } = await executed(run);

      expect([status, probes.length, attested]).toEqual(["finished", 1, []]);
    },
    TIMEOUT,
  );
});
