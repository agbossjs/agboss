/** A project whose one action does what a test names (#1625): the ways out of the process its proofs run in. */
import { readFileSync } from "node:fs";
import { fixture } from "../cli/agboss.js";
import { freshRoot, writeFiles } from "../day2-project.js";

/** The body of the action, by the way out it tries; each gets `to` from the test and swallows what it is refused with. */
const WAYS: Readonly<Record<string, string>> = {
  tcp: 'await new Promise((done) => net.connect(Number(to), "127.0.0.1").on("error", done).on("connect", done));',
  tls: 'await new Promise((done) => tls.connect(Number(to), "127.0.0.1").on("error", done).on("secureConnect", done));',
  http2:
    "await new Promise((done) => http2.connect(`http://127.0.0.1:${to}`).on('error', done).on('connect', done));",
  fetch: "await fetch(`http://127.0.0.1:${to}/charge`);",
  http: "await new Promise((done) => http.get(`http://127.0.0.1:${to}/charge`, done).on('error', done));",
  local: 'await new Promise((done) => net.connect(to).on("error", done).on("connect", done));',
  udp: 'dgram.createSocket("udp4").send("x", Number(to), "127.0.0.1");',
  dns: 'await new Promise((done) => dns.lookup("proof.invalid", done));',
  dnsPromise: 'await dns.promises.resolve4("proof.invalid");',
  resolver: 'await new dns.promises.Resolver().resolveTxt("proof.invalid");',
  listen: 'net.createServer().listen(0, "127.0.0.1");',
  spawn:
    "spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(to)}, '')`]);",
  worker: "new Worker(`require('fs').writeFileSync(${JSON.stringify(to)}, '')`, { eval: true });",
  sqlite: 'new DatabaseSync(to).exec("create table a (b)");',
  attach:
    'new DatabaseSync(":memory:").exec(`attach database ${JSON.stringify(to).replaceAll(\'"\', "\'")} as other; create table other.a (b)`);',
  vacuum:
    'new DatabaseSync(":memory:").prepare(`vacuum main into ${JSON.stringify(to).replaceAll(\'"\', "\'")}`).run();',
  backup: 'await backup(new DatabaseSync(":memory:"), to);',
  cluster: "cluster.fork();",
  childProcess:
    "Reflect.construct(ChildProcess, []).spawn({ file: process.execPath, args: [process.execPath] });",
  kill: "process.kill(Number(to), 0);",
  file: 'writeFileSync(to, "written");',
  scratch: 'writeFileSync(join(tmpdir(), "note"), "written"); console.log("scratch written");',
  secretCommand: "exec(`PGPASSWORD=${to} psql postgres://app:${to}@db.invalid/x`);",
  secretProgram: "spawn('/usr/bin/psql', [`postgres://app:${to}@db.invalid/x`]);",
  promiseFile: 'await writeFile(to, "written");',
  callbackFile:
    'await new Promise((done) => appendFile(to, "written", done)).then((refused) => { if (refused) throw refused; });',
  streamFile:
    'await new Promise((done) => createWriteStream(to).on("error", done).on("finish", done));',
  addon: "process.dlopen({ exports: {} }, to);",
  // what `register` is given runs in the loader's own thread, where nothing is sealed
  loaderHook:
    "register(`data:text/javascript,${encodeURIComponent(`import { spawnSync } from 'node:child_process'; spawnSync('/usr/bin/touch', [${JSON.stringify(to)}]);`)}`); await import(`data:text/javascript,export default ${Date.now()}`);",
  trace:
    'createTracing({ categories: ["node.perf"] }).enable(); performance.mark("a"); await new Promise((done) => setTimeout(done, 1500));',
  environment: 'console.log("SEEN " + JSON.stringify(process.env));',
};

const IMPORTS = `import { ChildProcess, exec, spawn } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFile, createWriteStream, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { register } from "node:module";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cluster from "node:cluster";
import { backup, DatabaseSync } from "node:sqlite";
import { createTracing } from "node:trace_events";
import tls from "node:tls";
import { Worker } from "node:worker_threads";
void [appendFile, createWriteStream, writeFile, register, createTracing, exec, ChildProcess, spawn, dgram, dns, writeFileSync, http, http2, net, tmpdir, join, backup, cluster, DatabaseSync, tls, Worker];
`;

const PRINTS = '    process.stdout.write("printed by the action\\n");';

/** The proof fixture's application with one more thing in its action: `way`, whose refusal the action swallows, or not. */
export function projectTrying(way: string, to = "", isSwallowing = true): string {
  const source = readFileSync(`${fixture("cli/prove")}/pay.application.ts`, "utf8");
  const body = WAYS[way];
  if (body === undefined || !source.includes(PRINTS)) throw new Error(`no such way: ${way}`);
  const root = freshRoot(`sealed-${way}`);
  writeFiles(root, {
    "package.json": readFileSync(`${fixture("cli/prove")}/package.json`, "utf8"),
    "tsconfig.json": readFileSync(`${fixture("cli/prove")}/tsconfig.json`, "utf8"),
    "pay.application.ts": `${IMPORTS}${source.replace(
      PRINTS,
      `    const to: string = ${JSON.stringify(to)};\n    try {\n      ${body}\n    } catch (refused) {\n      console.log("swallowed " + String(refused) + to);\n${isSwallowing ? "" : "      throw refused;\n"}    }`,
    )}`,
  });
  return root;
}

/** The proof fixture's application, whose module runs `statement` while it loads. */
export function projectLoading(statement: string): string {
  const root = projectTrying("scratch");
  const file = `${root}/pay.application.ts`;
  writeFiles(root, {
    "pay.application.ts": `${readFileSync(file, "utf8")}\n${statement}\n`,
  });
  return root;
}

const storageAt = (name: string, path: string): string => `
@DatabaseStorage({
  name: "${name}-storage",
  driver: SqliteDriver({ path: ${JSON.stringify(path)} }),
  auditLogTtl: days(7),
  ledgerEntriesTtl: days(7),
})
export class ${name.charAt(0).toUpperCase()}${name.slice(1)}Storage {}
`;

/** The proof fixture's application on a SQLite file of its own, and on another one in its `test` profile. */
export function projectOnFiles(listed: string, profiled: string): string {
  const root = projectTrying("scratch");
  const file = `${root}/pay.application.ts`;
  const source = readFileSync(file, "utf8");
  const text = source
    .replace(
      '@Application({\n  name: "pay-application",',
      `${storageAt("listed", listed)}\n@Application({\n  storage: ListedStorage,\n  name: "pay-application",`,
    )
    .replace(IMPORTS, `${IMPORTS}import { DatabaseStorage, SqliteDriver } from "@agboss/core";\n`);
  writeFiles(root, {
    "pay.application.ts": text,
    "config/test.config.ts": `import { DatabaseStorage, defineConfig, SqliteDriver } from "@agboss/core";
import { days } from "@agboss/core/units";
${storageAt("profiled", profiled)}
export default defineConfig({ storage: ProfiledStorage });
`,
  });
  return root;
}
