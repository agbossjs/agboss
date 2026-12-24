/**
 * #195: importing the root entry `agboss` has no side effects — no tracing (Langfuse,
 * OpenTelemetry), no MCP SDK, no SQLite, no `.env`, no environment reads by package code and no open
 * handles. Each import runs in a fresh Node process on `dist`, the package as a user installs it.
 * #205: the import stays lean — a module budget, and nothing of the `agboss` CLI (agboss-cli).
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runNode } from "../helpers/process.js";

const dist = new URL("../../dist/", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "agboss-side-effects-"));

/** Imports one module, then reports what it loaded, which env variables package code read, handles. */
const PROBE = `import { registerHooks } from "node:module";

const loaded = new Set();
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    loaded.add(resolved.url);
    return resolved;
  },
});

const self = import.meta.url;
/** A read by package code: a frame of a file outside Node itself and outside this probe. */
const byPackageCode = () =>
  (new Error().stack ?? "")
    .split("\\n")
    .slice(2)
    .some((frame) => frame.includes("file://") && !frame.includes(self));

const reads = new Set();
const record = (key) => {
  if (byPackageCode()) reads.add(String(key));
};
process.env = new Proxy(process.env, {
  get: (target, key) => (record(key), Reflect.get(target, key)),
  has: (target, key) => (record(key), Reflect.has(target, key)),
  ownKeys: (target) => (record("*"), Reflect.ownKeys(target)),
});

// stdout / stderr are created on first use: open them first, they are not the package's handles
void [process.stdout, process.stderr];
// a CloseReq is a pending close of a handle already closed (Node 22 reports one of stdio's), not a handle held
const open = () => process.getActiveResourcesInfo().filter((kind) => kind !== "CloseReq");
const before = open();
const api = await import(process.argv[2]);
await new Promise((resolve) => setImmediate(resolve));
const after = open();

process.stdout.write(
  JSON.stringify({ exports: Object.keys(api), loaded: [...loaded], reads: [...reads], before, after }),
);
`;

interface Probe {
  readonly exports: readonly string[];
  readonly loaded: readonly string[];
  readonly reads: readonly string[];
  readonly before: readonly string[];
  readonly after: readonly string[];
}

/** What the root import must never load: tracing, the MCP SDK, SQLite, `.env`, child processes. */
const FORBIDDEN =
  /node_modules\/(@langfuse|@opentelemetry|@modelcontextprotocol|dotenv|langfuse)\/|^node:(sqlite|child_process)$/;

/** What only the CLI or `loadWorkflow` needs: the compiler, tsx, prompts, the OpenAPI parser. */
const CLI_ONLY = /node_modules\/(typescript|tsx|esbuild|@inquirer|@apidevtools)\//;
/**
 * Modules the root import may load (1,149 at #205; the decorators entry loaded 3,769 before; 1,500
 * at #340 for its public names; 1,505 at #807 for the A2A task store's contract, its in-memory
 * default and the execution-control seams — the SQLite store is in `@agboss/core/a2a`, the
 * projection and the tree reads load on first use); 1,510 at #795 for the outbound-call contract's
 * module; 1,511 at #824 for the assembly rule that keeps an application's A2A tasks where its
 * instances share them, `[a2a.task-store-not-shared]`; 1,523 at #825, after #809, for the business
 * keys' fingerprints and idempotency keys, the keys the framework made, the paged listing, the
 * reconciliation's verdicts, the key fields' and the store descriptors' rules (each its own module
 * under the line limits). #834: the application's retention group, the environment fields'
 * helpers, createApp's own options and how a refused value is shown (each its own module under the
 * line limits); 1,532 at #817: a usage record's ledger state, the cost categories and a restored
 * state's usage, modules of their own; 1,533 at #847: the SQLite audit log in
 * its own module, beside its lease store (the line limits); 1,534 at #853: a lost pass's records on
 * the visit path and the cost sources, modules of their own (its recovery-side reader loads on
 * first use); 1,543 at #859: the A2A files' contract with its inline default, the `Files`
 * service, the file DTOs, options and errors, the storage tier's assembly rule and the client's file
 * parts, modules of their own (the service's work, the url fetch, the media checks and the client's
 * download load on first use); 1,544 with #889's audit log beside it; 1,546 at #890:
 * `FencedEffects`, the fenced effect's app-facing service (a core service the container makes, so
 * never loaded lazily; the store's module is at its line limit), and a workflow's container options
 * (`app/workflow-lifecycle.ts`: a workflow on its own runs it on its infrastructure's store), modules
 * of their own.; 1,549 at #860: the direct A2A
 * messages' store contract and its in-memory default (a built-in contract's default is resolved at
 * the root, as every store's) and the direct-reply skills' assembly rule — the server's reply path,
 * the SQLite store, the sweep and the client's retention load on first use. #956: the OpenAI
 * chat client (`@langchain/openai` and the OpenAI SDK, 288 modules) loads on a model's first call,
 * not when the root is read — the root is 1,269 now, the budget 1,430: about 160 modules of
 * headroom for the decorators and types to come, and it only ever goes down. 1,450 at #899 PR 2 (the
 * root is 1,428 then, 1,420 before it): the files' guards — the mask, the answer picks, the decision
 * models' parts, the views and the readers of the files — modules of their own under the line limits;
 * the guarded views of the guardrails and the judges and the answer's guard load on first use.
 * 1,460 at #1325a (the root was 1,449): the error families — `LimitError`, `StepError`, `Result`, … —
 * are values of the root by contract, each family a type, a namespace and a constructor in one module
 * under the line limit: 9 modules (the families of the stores entry load only with it).
 * 1,465 at #1324b (the root was 1,461): `defineEnv`, the typed `env` readers and their parsers are root values by
 * contract and the container resolves a `defineEnv` token: 3 modules.
 * 1,490 at #1321a (the root was 1,487): the storage components, their drivers, settings, rules and the
 * reading of a driver's references — modules of their own under the line limits.
 * 1,500 at #1307a / #1310c (the root was 1,490): the pause targets, the channel selector, interpreter
 * and listener, and the rules of the targets — 5 modules of their own under the line limits.
 * 1,520 at the 0.1.1 rework integration (the root was 1,512): the observer, tool-interceptor, driver-provider
 * and metadata modules the rework chains added, each under the line limits.
 * 1,530 at #1325c: an error reports itself (`error.format()`, `console.log(error)`) — the stack, the
 * span and the report modules, the error options, and the flow's call-site registers: 8 modules of their own.
 * 1,560 at the 0.1.1 rework integration, round 2 (the root loaded 1,545): the judge, memory, rag-source,
 * flow and guardrail modules the rework chains added, each under the line limits.
 * 1,730 at 0.1.2 (#1401, #1458: the root loaded 1,702 before the lift's modules): the checkpoint's seal, the
 * framework's hold on a tree (its reasons, its in-memory marks, the park and the lift) and the step that must not run.
 * 1,740 at #1462 part 1 (the root loaded 1,731): the stream's ceiling and the undo's bound, a module each.
 * 1,780 at #1471 (the root loaded 1,759): erasure by key — the lease store's job and block state, the data
 * maps' executors of the in-memory and SQLite stores and the engine behind `app.eraseData`, modules of their
 * own under the line limits (the engine loads when a call is made).
 * 1,830 at the 0.1.2 train, round 2 (the root loaded 1,811): the build manifest and its inventory (#1461), the trust
 * surface (#1466, #1467) and the erasure engine's parts (#1471), each a module of its own under the line limits.
 * 1,850 at the 0.1.2 train, round 3 (the root loaded 1,831): the anonymisation of an actor (#1471) and the
 * casesFrom reader (#888), each a module of its own under the line limits.
 * 1,870 at #1492 (the root loaded 1,851): the poll of a pause its channel sent — the repository's poll part, its
 * transitions and state, the in-memory and SQLite layers and the SQLite delegation, each a module of its own under the line limits.
 * 1,900 at #1613 (the root loads 1,875): the execution stream — its store contract and in-memory default, the reader, the
 * recorder, masker and observer, the retentions and the wire helpers, modules of their own under the line limits (the SQLite
 * store, the SSE writers, the CLI's reader and the inspector load on first use or live in the CLI).
 * 1,910 at #1611 (the root loads 1,902): the spans and links of a pass — the trace a pass runs in, the link to the span a
 * lost pass got to and the next turn's link to the previous one, a module each under the line limits.
 * 1,910 at #1703 (the root loads 1,902): the decision models' media — `Decision.audio` / `.video` / `.file` and their
 * parts (a root value by contract), the media guard of a decision's PII reading and the audit of what was sent, a module
 * each under the line limits.
 * 1,920 with #1611 and #1703 both in main (the root loads 1,911): each line above was measured on its own branch; together
 * they load the modules of both, nothing new.
 * 1,920 at #1618, over main's two above (the root loads 1,911 here, main's 1,910 and one more): the cloud auth
 * descriptors — `AwsAuth`, `AzureAuth`, `GcpAuth`, root values by contract, one module of type-only imports; the drivers
 * and the credential sources load on first use. CI counts a few modules more than a local run; the step leaves room.
 * 1,930 with #1703's feature sets, #1569, #1689's observability summary and #1623 in main together (CI counts 1,925):
 * each merged under 1,920 on its own branch; together they load the modules of all four, nothing else.
 * 1,940 at #1571 (CI counts 1,933): the ask of a missing required input — its pause, epoch, answer and visit, the
 * hold policy's ask rules and its describe line, a module each under the line limits; and the visit's reported write,
 * split out of `visit.ts` for its line limit.
 * 1,940 with #1618's Bedrock and Azure parts over main's #1571 (the root loads 1,934 here with this test's probe): they
 * add no module of the root, every module it loads is one of main's.
 * 1,945 with #1689's fence-row GC over main (the root loads 1,937 there, three modules more: the in-memory stores' probe
 * rows, the local-disk file store's erase and probe, the stores an erasure and the GC both ask; the GC itself loads on
 * first use). CI counts a few modules more than a local run: the step leaves room for them.
 * 1,958 at #1616, 13 more: the options of the tenants' share and their rule, and what the in-memory queues, the defaults of the
 * root, share: the order, the tenants' state and its data map, the waiting rows, and the claims, the rows and the erasure split
 * out of the two queues for their line limits. The SQLite side loads on first use.
 * 1,960 with #1616's levels, 2 more, each split out for the line limit: what a level of the in-memory queues keeps, and the
 * expiry of the in-memory effects and calls.
 * 1,965 with #1616's workers, 5 more: the mark of a run that waits for its children, the instance's share of the caps, and the
 * idle looks and the metrics' reads split out for their files' line limits, a module each.
 */
const MODULE_BUDGET = 1_965;

async function importInFreshProcess(module: string): Promise<Probe> {
  const probe = join(dir, "probe.mjs");
  writeFileSync(probe, PROBE);
  const run = await runNode([probe, module], {
    env: { ...process.env, LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", TERN_DB: "x" },
  });
  expect(run.stderr).toBe("");
  return JSON.parse(run.stdout) as Probe;
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the root entry has no side effects (#195)", () => {
  it("loads no tracing, MCP, SQLite or .env, reads no env variable and opens no handle", async () => {
    expect(existsSync(new URL("index.js", dist)), "build the package first: npm run build").toBe(
      true,
    );

    const root = await importInFreshProcess(fileURLToPath(new URL("index.js", dist)));

    expect(root.exports).toEqual(
      expect.arrayContaining(["createApp", "Agent", "Workflow", "onStart"]),
    );
    expect(root.loaded.filter((url) => FORBIDDEN.test(url))).toEqual([]);
    expect(root.reads).toEqual([]);
    expect(root.after).toEqual(root.before);
  });

  it("#205 AC1: stays under the module budget and loads nothing of the CLI", async () => {
    const root = await importInFreshProcess(fileURLToPath(new URL("index.js", dist)));

    expect(root.loaded.length).toBeLessThan(MODULE_BUDGET);
    expect(root.loaded.filter((url) => CLI_ONLY.test(url))).toEqual([]);
    expect(root.loaded.filter((url) => url.endsWith("/dist/internal.js"))).toEqual([]);
  });

  it("#1618: loads the cloud auth descriptors only — no signer, no credential chain, no token source, no Bedrock or Azure wire", async () => {
    const root = await importInFreshProcess(fileURLToPath(new URL("index.js", dist)));

    const cloud = root.loaded.filter((url) =>
      /\/dist\/(?:cloud|models\/(?:bedrock|azure))\//.test(url),
    );
    expect(cloud.map((url) => url.split("/dist/")[1])).toEqual(
      expect.not.arrayContaining([
        expect.stringMatching(
          /aws-sigv4|aws-credentials|aws-event-stream|azure-entra|gcp-auth|-handler|-chat-model|-transport|-wire|-embeddings\.js/,
        ),
      ]),
    );
    expect(root.reads).toEqual([]);
  });

  it("the probe sees modules and env reads: agboss/mcp loads the MCP SDK", async () => {
    const mcp = await importInFreshProcess(fileURLToPath(new URL("mcp/index.js", dist)));
    const reader = join(dir, "reader.mjs");
    writeFileSync(reader, "export const key = process.env.LANGFUSE_PUBLIC_KEY;\n");

    expect((await importInFreshProcess(reader)).reads).toEqual(["LANGFUSE_PUBLIC_KEY"]);

    expect(mcp.loaded.some((url) => url.includes("node_modules/@modelcontextprotocol/sdk/"))).toBe(
      true,
    );
  });
});
