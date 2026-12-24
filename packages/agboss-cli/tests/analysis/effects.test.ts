import { describe, expect, it } from "vitest";
import { componentsOf } from "../../src/analysis/components.js";
import { effectFindingsOf } from "../../src/analysis/effects.js";
import { projectOf } from "./project.js";

/** The findings of a project, each `code class: …` cut to its start. */
function findingsOf(files: Readonly<Record<string, string>>): string[] {
  const project = projectOf(files);
  return effectFindingsOf(project, componentsOf(project)).map(
    (one) => `${one.code} ${one.component.className}`,
  );
}

const HEAD =
  'import { Injectable, Tool, Action, Port, Router, Idempotency, AllowAmbientEffects, McpServer, InjectionToken, SqliteConnection, Clock } from "@agboss/core";\n';

describe("#1459 [effect.service-undeclared]: rules 1-4 of decision 57", () => {
  it("rule 3: an ambient I/O global in the service, or in a helper it imports", () => {
    expect(
      findingsOf({
        "src/a.service.ts": `${HEAD}@Injectable()\nexport class A { go() { return fetch("https://x"); } }\n`,
        "src/b.service.ts": `${HEAD}import { ping } from "./helper.js";\n@Injectable()\nexport class B { go() { return ping(); } }\n`,
        "src/helper.ts": "export const ping = () => process.env.TOKEN;\n",
      }),
    ).toEqual(["effect.service-undeclared A", "effect.service-undeclared B"]);
  });

  it("rule 4: a runtime import outside @agboss/*, import type and the pure Node stdlib", () => {
    expect(
      findingsOf({
        "src/a.service.ts": `${HEAD}import { z } from "zod";\n@Injectable()\nexport class A { x = z; }\n`,
        "src/b.service.ts": `${HEAD}import { join } from "node:path";\nimport type { Foo } from "zod";\n@Injectable()\nexport class B { go(f: Foo) { return join("a", String(f)); } }\n`,
        "src/c.service.ts": `${HEAD}import { readFileSync } from "node:fs";\n@Injectable()\nexport class C { go() { return readFileSync; } }\n`,
      }),
    ).toEqual(["effect.service-undeclared A", "effect.service-undeclared C"]);
  });

  it("rule 2: a framework token outside the closed pure allowlist in deps", () => {
    expect(
      findingsOf({
        "src/a.service.ts": `${HEAD}@Injectable({ deps: [SqliteConnection] })\nexport class A { constructor(readonly db: SqliteConnection) {} }\n`,
        "src/b.service.ts": `${HEAD}@Injectable({ deps: [Clock] })\nexport class B { constructor(readonly clock: Clock) {} }\n`,
      }),
    ).toEqual(["effect.service-undeclared A"]);
  });

  it("rule 1: a port or a token in deps, also through an undeclared service", () => {
    expect(
      findingsOf({
        "src/port.ts": `${HEAD}@Port({ effect: "reads" })\nexport abstract class Lookup {}\nexport const MAILER = new InjectionToken<object>("mailer", { effect: "writes-external" });\n`,
        "src/a.service.ts": `${HEAD}import { Lookup, MAILER } from "./port.js";\n@Injectable({ deps: [Lookup] })\nexport class A { constructor(readonly l: Lookup) {} }\n@Injectable({ deps: [MAILER] })\nexport class B { constructor(readonly m: object) {} }\n@Injectable({ deps: [A] })\nexport class C { constructor(readonly a: A) {} }\n`,
      }),
    ).toEqual([
      "effect.service-undeclared A",
      "effect.service-undeclared B",
      "effect.service-undeclared C",
    ]);
  });

  it("a declared service, and one that touches nothing, pass", () => {
    expect(
      findingsOf({
        "src/a.service.ts": `${HEAD}@Injectable({ effect: "writes-external" })\nexport class A { go() { return fetch("https://x"); } }\n@Injectable()\nexport class Plain { go() { return 1; } }\n`,
      }),
    ).toEqual([]);
  });

  it("@AllowAmbientEffects does not exempt an @Injectable from declaring its effect", () => {
    expect(
      findingsOf({
        "src/a.service.ts": `${HEAD}@AllowAmbientEffects({ reason: "a probe" })\n@Injectable()\nexport class A { go() { return fetch("https://x"); } }\n`,
      }),
    ).toEqual(["effect.service-undeclared A"]);
  });
});

describe("#1459 [effect.ambient-io]: a tool, an action or a read-only kind does no I/O of its own", () => {
  it("fetch directly, or through a helper module; node:http", () => {
    expect(
      findingsOf({
        "src/a.tool.ts": `${HEAD}@Tool({ effect: "read-only" })\nexport class ATool { execute() { return fetch("https://x"); } }\n`,
        "src/b.tool.ts": `${HEAD}import { post } from "./helper.js";\n@Action({ timeout: 30000, effect: "read-only" })\nexport class BAction { execute() { return post(); } }\n`,
        "src/helper.ts": 'export const post = () => fetch("https://x", { method: "POST" });\n',
        "src/c.tool.ts": `${HEAD}import { request } from "node:http";\n@Tool({ effect: "read-only" })\nexport class CTool { execute() { return request; } }\n`,
      }),
    ).toEqual(["effect.ambient-io ATool", "effect.ambient-io BAction", "effect.ambient-io CTool"]);
  });

  it("the marked escape hatch lets it through; an unmarked neighbour still fails", () => {
    expect(
      findingsOf({
        "src/a.tool.ts": `${HEAD}@AllowAmbientEffects({ reason: "a health probe of our own service" })\n@Tool({ effect: "at-least-once", reason: "r" })\nexport class ATool { execute() { return fetch("https://x"); } }\n@Tool({ effect: "at-least-once", reason: "r" })\nexport class Other { execute() { return fetch("https://y"); } }\n`,
      }),
    ).toEqual(["effect.ambient-io Other"]);
  });

  it("a Tool imported from a package that is not the framework is no component", () => {
    expect(
      findingsOf({
        "src/own.ts":
          'import { Tool } from "./deco.js";\n@Tool()\nexport class Mine { go() { return fetch("x"); } }\n',
        "src/deco.ts": "export const Tool = () => () => {};\n",
      }),
    ).toEqual([]);
  });
});

describe("#1459 [effect.read-only-kind]: decision 73 and the other kinds read only", () => {
  it("a router, or a tool approval, that injects a writing service", () => {
    expect(
      findingsOf({
        "src/w.service.ts": `${HEAD}@Injectable({ effect: "writes-external" })\nexport class Mailer {}\n`,
        "src/r.router.ts": `${HEAD}import { Mailer } from "./w.service.js";\n@Router({ deps: [Mailer] })\nexport class MailRouter { constructor(readonly m: Mailer) {} }\n`,
        "src/ok.router.ts": `${HEAD}@Router({ deps: [Clock] })\nexport class OkRouter { constructor(readonly c: Clock) {} }\n`,
      }),
    ).toEqual(["effect.read-only-kind MailRouter"]);
  });

  it("#1615: a schedule whose buildInput could write, or does I/O of its own", () => {
    const schedule = 'import { Schedule, Clock } from "@agboss/core";\n';
    expect(
      findingsOf({
        "src/w.service.ts": `${HEAD}@Injectable({ effect: "writes-external" })\nexport class Mailer {}\n`,
        "src/m.schedule.ts": `${schedule}import { Mailer } from "./w.service.js";\n@Schedule({ deps: [Mailer] })\nexport class MailSchedule { constructor(readonly m: Mailer) {} }\n`,
        "src/f.schedule.ts": `${schedule}@Schedule({})\nexport class FetchSchedule { buildInput() { return fetch("https://x"); } }\n`,
        "src/ok.schedule.ts": `${schedule}@Schedule({ deps: [Clock] })\nexport class OkSchedule { constructor(readonly c: Clock) {} }\n`,
      }).sort(),
    ).toEqual(["effect.ambient-io FetchSchedule", "effect.read-only-kind MailSchedule"]);
  });
});

describe("#1459 FileRedactor and FileTranscriber: read-only by kind, with no decorator to say so (decision 61)", () => {
  const FILES =
    'import { Injectable, FileRedactor, FileTranscriber, Clock } from "@agboss/core";\nimport * as agboss from "@agboss/core";\n';

  it("one that does ambient I/O is [effect.ambient-io], and is no [effect.service-undeclared]", () => {
    expect(
      findingsOf({
        "src/r.ts": `${FILES}@Injectable()\nexport class LoudRedactor extends FileRedactor { go() { return fetch("https://x"); } }\n`,
        "src/t.ts": `${FILES}@Injectable()\nexport class LoudTranscriber extends agboss.FileTranscriber { go() { return process.env.KEY; } }\n`,
        "src/q.ts": `${FILES}@Injectable()\nexport class QuietRedactor extends FileRedactor { go() { return 1; } }\n`,
      }),
    ).toEqual(["effect.ambient-io LoudRedactor", "effect.ambient-io LoudTranscriber"]);
  });

  it("one that injects a writing service is [effect.read-only-kind]", () => {
    expect(
      findingsOf({
        "src/w.service.ts": `${HEAD}@Injectable({ effect: "writes-external" })\nexport class Mailer {}\n`,
        "src/r.ts": `${FILES}import { Mailer } from "./w.service.js";\n@Injectable({ deps: [Mailer] })\nexport class MailRedactor extends FileRedactor { constructor(readonly m: Mailer) { super(); } }\n`,
      }),
    ).toEqual(["effect.read-only-kind MailRedactor"]);
  });

  it("a class of the project's own named FileRedactor is no framework class", () => {
    expect(
      findingsOf({
        "src/own.ts": `${HEAD}class FileRedactor {}\n@Injectable()\nexport class Own extends FileRedactor { go() { return fetch("x"); } }\n`,
      }),
    ).toEqual(["effect.service-undeclared Own"]);
  });
});

describe("#1459 [effect.unprotected-write]: an idempotent component writes only inside its guard", () => {
  const SERVICES = `${HEAD}@Injectable({ effect: "writes-db" })\nexport class Repo { save(x: string) { return x; } }\n@Injectable({ effect: "writes-external" })\nexport class Mail { send(x: string) { return x; } }\n@Injectable({ effect: "writes-idempotent", reason: "PUT with the client key" })\nexport class Put { put(x: string) { return x; } }\n@Injectable({ effect: "reads" })\nexport class Look { find(x: string) { return x; } }\n`;

  it("a write moved out of runOnce, an external call inside runOnce, a call outside sendOnce", () => {
    const found = findingsOf({
      "src/s.ts": SERVICES,
      "src/a.action.ts": `import { Action, Idempotency } from "@agboss/core";\nimport { Repo, Mail, Put, Look } from "./s.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [Repo, Mail, Put, Look, Idempotency] })\nexport class OutOfRunOnce {\n  constructor(private readonly repo: Repo, private readonly mail: Mail, private readonly put: Put, private readonly look: Look, private readonly idempotency: Idempotency) {}\n  async execute() {\n    this.look.find("a");\n    this.repo.save("a");\n    await this.idempotency.runOnce({ name: "n", key: "k", ttl: 1, execute: () => this.mail.send("a") });\n    this.put.put("a");\n  }\n}\n`,
    });
    expect(found).toEqual([
      "effect.unprotected-write OutOfRunOnce",
      "effect.unprotected-write OutOfRunOnce",
      "effect.unprotected-write OutOfRunOnce",
    ]);
  });

  it("each write inside the callback of its kind passes, also through a private helper", () => {
    expect(
      findingsOf({
        "src/s.ts": SERVICES,
        "src/a.action.ts": `import { Action, Idempotency } from "@agboss/core";\nimport { Repo, Mail, Put, Look } from "./s.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [Repo, Mail, Put, Look, Idempotency] })\nexport class Clean {\n  constructor(private readonly repo: Repo, private readonly mail: Mail, private readonly put: Put, private readonly look: Look, private readonly idempotency: Idempotency) {}\n  async execute() {\n    this.look.find("a");\n    await this.idempotency.runOnce({ name: "n", key: "k", ttl: 1, execute: () => this.store("a") });\n    await this.idempotency.sendOnce({ name: "m", target: "t", ttl: 1, timeout: 1, request: {}, send: () => this.mail.send("a"), recovery: {} });\n    await this.idempotency.fenced("p", () => this.put.put("a"));\n  }\n  private store(x: string) { return this.repo.save(x); }\n}\n`,
      }),
    ).toEqual([]);
  });

  it("an at-least-once component is not checked", () => {
    expect(
      findingsOf({
        "src/s.ts": SERVICES,
        "src/a.action.ts": `import { Action } from "@agboss/core";\nimport { Repo } from "./s.js";\n@Action({ timeout: 30000, effect: "at-least-once", reason: "r", deps: [Repo] })\nexport class Free {\n  constructor(private readonly repo: Repo) {}\n  execute() { return this.repo.save("a"); }\n}\n`,
      }),
    ).toEqual([]);
  });
});

describe("#1492 a channel's poll() reads only", () => {
  const CHANNEL = 'import { Injectable, Channel, Idempotency } from "@agboss/core";\n';

  it("a call on a service that writes, reached from poll through the class's own methods, is a finding; one in send is not", () => {
    expect(
      findingsOf({
        "src/ci.service.ts": `${CHANNEL}@Injectable({ effect: "writes-external" })\nexport class Writer { go() { return 1; } }\n@Injectable({ effect: "reads" })\nexport class Reader { get() { return 1; } }\n`,
        "src/ci.channel.ts": `${CHANNEL}import { Writer, Reader } from "./ci.service.js";\n@Channel({ name: "ci-channel", target: Target, ttl: 1, deps: [Writer, Reader] })\nexport class CiChannel {\n  constructor(private readonly writer: Writer, private readonly reader: Reader) {}\n  send() { return this.writer.go(); }\n  async poll() { this.reader.get(); return this.check(); }\n  private check() { return this.writer.go(); }\n}\nclass Target {}\n`,
      }),
    ).toEqual(["effect.unprotected-write CiChannel"]);
  });

  it("a poll that only reads, and a channel with no poll, pass; Idempotency in a poll is a finding", () => {
    expect(
      findingsOf({
        "src/ci.service.ts": `${CHANNEL}@Injectable({ effect: "reads" })\nexport class Reader { get() { return 1; } }\n`,
        "src/ok.channel.ts": `${CHANNEL}import { Reader } from "./ci.service.js";\n@Channel({ name: "ok-channel", target: Target, ttl: 1, deps: [Reader] })\nexport class OkChannel {\n  constructor(private readonly reader: Reader) {}\n  async poll() { return this.reader.get(); }\n}\n@Channel({ name: "none-channel", target: Target, ttl: 1 })\nexport class NoPollChannel { send() { return 1; } }\nclass Target {}\n`,
        "src/bad.channel.ts": `${CHANNEL}@Channel({ name: "bad-channel", target: Target, ttl: 1, deps: [Idempotency] })\nexport class BadChannel {\n  constructor(private readonly idempotency: Idempotency) {}\n  async poll() { return this.idempotency.runOnce({ name: "x", execute: () => 1 }); }\n}\nclass Target {}\n`,
      }),
    ).toEqual(["effect.unprotected-write BadChannel"]);
  });
});

describe("#1459 Decision 146 item 1: self-fenced writes-idempotent services and fenced ports in AST", () => {
  const FACADE_BASE = `${HEAD}@Injectable({ effect: "writes-db" })\nexport class Repo { save(x: string) { return x; } }\n@Injectable({ effect: "writes-external" })\nexport class Mail { send(x: string) { return x; } }\n@Injectable({ effect: "writes-idempotent", reason: "PUT" })\nexport class LeafPut { put(x: string) { return x; } }\n@Port({ effect: "writes-idempotent", reason: "fenced by impl", fenced: true })\nexport abstract class FencedPayPort { abstract charge(x: string): Promise<string>; }\n@Port({ effect: "writes-idempotent", reason: "leaf upsert" })\nexport abstract class LeafPayPort { abstract upsert(x: string): Promise<string>; }\n`;

  it("allows calling a self-fenced service or fenced port in an idempotent step's body, and forbids it inside every Idempotency callback and poll", () => {
    expect(
      findingsOf({
        "src/base.ts": FACADE_BASE,
        "src/facade.ts": `${HEAD}import { Repo, FencedPayPort } from "./base.js";\n@Injectable({ deps: [Idempotency, Repo], effect: "writes-idempotent", reason: "runOnce", injectAs: [FencedPayPort] })\nexport class CleanFacade {\n  constructor(private readonly idempotency: Idempotency, private readonly repo: Repo) {}\n  async charge(x: string) { return await this.idempotency.runOnce({ name: "c", execute: () => this.store(x) }); }\n  onDestroy() { return undefined; }\n  private store(x: string) { return this.repo.save(x); }\n}\n`,
        "src/ok.action.ts": `${HEAD}import { FencedPayPort } from "./base.js";\nimport { CleanFacade } from "./facade.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [FencedPayPort, CleanFacade] })\nexport class OkBodyAction {\n  constructor(private readonly port: FencedPayPort, private readonly svc: CleanFacade) {}\n  async execute() { await this.port.charge("1"); return await this.helper(); }\n  private helper() { return this.svc.charge("2"); }\n}\n`,
        "src/bad.action.ts": `import { Action, Channel, Idempotency, OutboundRecovery } from "@agboss/core";\nimport { FencedPayPort, LeafPayPort } from "./base.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [Idempotency, FencedPayPort, LeafPayPort] })\nexport class MisusedAction {\n  constructor(private readonly idempotency: Idempotency, private readonly port: FencedPayPort, private readonly leaf: LeafPayPort) {}\n  async execute() {\n    await this.leaf.upsert("bad-body");\n    await this.idempotency.runOnce({ name: "r", execute: () => this.port.charge("in-run-once") });\n    await this.idempotency.fenced("f", () => this.port.charge("in-fenced"));\n    await this.idempotency.sendOnce({\n      name: "s", target: "t", ttl: 1, timeout: 1, request: {},\n      send: () => this.port.charge("in-send"),\n      isDefiniteFailure: () => { void this.port.charge("in-def"); return false; },\n      recovery: OutboundRecovery.permanentLookup(async () => this.port.charge("in-reconcile")),\n    });\n  }\n}\n@Channel({ name: "p-channel", target: Target, ttl: 1, deps: [FencedPayPort] })\nexport class PollFacadeChannel {\n  constructor(private readonly port: FencedPayPort) {}\n  send() { return 1; }\n  async poll() { return await this.port.charge("in-poll"); }\n}\nclass Target {}\n`,
      }),
    ).toEqual([
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write MisusedAction",
      "effect.unprotected-write PollFacadeChannel",
    ]);
  });

  it("attack: walks public methods of Idempotency-owning @Injectable services so unfenced writes inside the facade are refused", () => {
    expect(
      findingsOf({
        "src/base.ts": FACADE_BASE,
        "src/broken.ts": `${HEAD}import { Repo, Mail } from "./base.js";\n@Injectable({ deps: [Idempotency, Repo, Mail], effect: "writes-idempotent", reason: "claims runOnce" })\nexport class BrokenFacade {\n  constructor(private readonly idempotency: Idempotency, private readonly repo: Repo, private readonly mail: Mail) {}\n  async saveBare(x: string) { return this.innerBare(x); }\n  async wrongGuard(x: string) { return await this.idempotency.runOnce({ name: "w", execute: () => this.mail.send(x) }); }\n  readonly arrowBare = (x: string) => this.repo.save(x);\n  private innerBare(x: string) { return this.repo.save(x); }\n}\n`,
      }),
    ).toEqual([
      "effect.unprotected-write BrokenFacade",
      "effect.unprotected-write BrokenFacade",
      "effect.unprotected-write BrokenFacade",
    ]);
  });
});

describe("#1459 Decision 146 item 2: static toolEffects on @McpServer in AST", () => {
  const MCP_SERVERS = `import { McpServer, McpServerClient, McpTransport } from "@agboss/core/mcp";\nconst tools = { read_doc: { output: Object }, write_doc: { output: Object }, put_doc: { output: Object } };\n@McpServer({ name: "mixed", transport: McpTransport.Http, url: "https://x", tools, toolEffects: { read_doc: "reads", put_doc: "writes-idempotent" } })\nexport class MixedMcp extends McpServerClient<typeof tools> {}\nconst readTools = { list_docs: { output: Object }, get_doc: { output: Object } };\n@McpServer({ name: "all-reads", transport: McpTransport.Http, url: "https://x", tools: readTools, toolEffects: { list_docs: "reads", get_doc: "reads" } })\nexport class AllReadsMcp extends McpServerClient<typeof readTools> {}\n@McpServer({ name: "files", transport: McpTransport.Http, url: "https://x", tools: { read_f: { output: Object }, write_f: { output: Object } }, effect: "reads", toolEffects: { write_f: "writes-external" } })\nexport class FilesMixedMcp extends McpServerClient<never> {}\n@McpServer({ name: "all-writes", transport: McpTransport.Http, url: "https://x", tools: { write_f: { output: Object } }, effect: "reads", toolEffects: { write_f: "writes-external" } })\nexport class AllWritesMcp extends McpServerClient<never> {}\n`;

  it("all-reads toolEffects server is not writing; mixed server allows literal reads in read-only steps and READ_ONLY_KINDS, and fails closed on writing tool, computed name or leaked this.mcp", () => {
    expect(
      findingsOf({
        "src/mcp.ts": MCP_SERVERS,
        "src/ok.ts": `${HEAD}import { MixedMcp, AllReadsMcp, FilesMixedMcp } from "./mcp.js";\n@Tool({ effect: "read-only", deps: [MixedMcp, AllReadsMcp, FilesMixedMcp] })\nexport class OkReadTool {\n  constructor(private readonly mixed: MixedMcp, private readonly all: AllReadsMcp, private readonly files: FilesMixedMcp) {}\n  async execute(name: "list_docs" | "get_doc") {\n    await this.all.call(name);\n    await this.files.call("read_f");\n    return await this.helper();\n  }\n  private helper() { const go = () => this.mixed.call("read_doc"); return go(); }\n}\n@Router({ deps: [MixedMcp, AllReadsMcp] })\nexport class OkRouter {\n  constructor(private readonly mixed: MixedMcp, private readonly all: AllReadsMcp) {}\n  async route() { await this.all.call("get_doc"); return await this.mixed.call("read_doc"); }\n}\n`,
        "src/attacks.ts": `${HEAD}import { MixedMcp, FilesMixedMcp, AllWritesMcp } from "./mcp.js";\nconst pick = (w: boolean): "read_doc" | "write_doc" => (w ? "write_doc" : "read_doc");\n@Tool({ effect: "read-only", deps: [MixedMcp] })\nexport class ComputedNameTool {\n  constructor(private readonly mcp: MixedMcp) {}\n  execute(flag: boolean) { return this.mcp.call(pick(flag)); }\n}\n@Action({ timeout: 30000, effect: "read-only", deps: [FilesMixedMcp] })\nexport class LiteralWriteAction {\n  constructor(private readonly mcp: FilesMixedMcp) {}\n  execute() { return this.mcp.call("write_f"); }\n}\n@Action({ timeout: 30000, effect: "read-only", deps: [MixedMcp] })\nexport class LeakedMcpAction {\n  constructor(private readonly mcp: MixedMcp) {}\n  execute() { const leaked = this.mcp; return leaked; }\n}\n@Tool({ effect: "read-only", deps: [MixedMcp] })\nexport class DestructuredThisTool {\n  constructor(private readonly mcp: MixedMcp) {}\n  execute() { const { mcp } = this; return mcp.call("write_doc"); }\n}\n@Router({ deps: [MixedMcp] })\nexport class BadMixedRouter {\n  constructor(private readonly mcp: MixedMcp) {}\n  route(t: "read_doc" | "write_doc") { return this.mcp.call(t); }\n}\n@Router({ deps: [AllWritesMcp] })\nexport class AllWritesRouter {\n  constructor(private readonly mcp: AllWritesMcp) {}\n}\n`,
      }),
    ).toEqual([
      "effect.read-only-reaches-write ComputedNameTool",
      "effect.read-only-reaches-write LiteralWriteAction",
      "effect.read-only-reaches-write LeakedMcpAction",
      "effect.read-only-reaches-write DestructuredThisTool",
      "effect.read-only-reaches-write BadMixedRouter",
      "effect.read-only-kind AllWritesRouter",
    ]);
  });

  it("in idempotent steps, reconcile and poll: literal reads pass, writing tools require their guard, and computed names or leaked this.mcp fail closed with [effect.unprotected-write]", () => {
    expect(
      findingsOf({
        "src/mcp.ts": MCP_SERVERS,
        "src/ok.ts": `import { Action, Channel, Idempotency, OutboundRecovery } from "@agboss/core";\nimport { MixedMcp } from "./mcp.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [Idempotency, MixedMcp] })\nexport class CleanIdempotentMcpAction {\n  constructor(private readonly idempotency: Idempotency, private readonly mcp: MixedMcp) {}\n  async execute() {\n    await this.mcp.call("read_doc");\n    await this.idempotency.fenced("p", () => this.mcp.call("put_doc"));\n    await this.idempotency.sendOnce({\n      name: "s", target: "t", ttl: 1, timeout: 1, request: {},\n      send: () => this.mcp.call("write_doc"),\n      recovery: OutboundRecovery.permanentLookup(() => this.mcp.call("read_doc")),\n    });\n  }\n}\n@Channel({ name: "ok-mcp-channel", target: Target, ttl: 1, deps: [MixedMcp] })\nexport class OkMcpChannel {\n  constructor(private readonly mcp: MixedMcp) {}\n  send() { return this.mcp.call("write_doc"); }\n  poll() { return this.mcp.call("read_doc"); }\n}\nclass Target {}\n`,
        "src/bad.ts": `import { Action, Channel, Idempotency, OutboundRecovery } from "@agboss/core";\nimport { MixedMcp } from "./mcp.js";\n@Action({ timeout: 30000, effect: "idempotent", deps: [Idempotency, MixedMcp] })\nexport class BadIdempotentMcpAction {\n  constructor(private readonly idempotency: Idempotency, private readonly mcp: MixedMcp) {}\n  async execute(dyn: "read_doc" | "write_doc") {\n    await this.mcp.call("write_doc");\n    await this.mcp.call("put_doc");\n    await this.mcp.call(dyn);\n    const leaked = this.mcp;\n    void leaked;\n    await this.idempotency.runOnce({ name: "r", execute: () => this.mcp.call("write_doc") });\n    await this.idempotency.sendOnce({\n      name: "s", target: "t", ttl: 1, timeout: 1, request: {},\n      send: () => this.mcp.call("put_doc"),\n      isDefiniteFailure: () => { void this.mcp.call("read_doc"); return false; },\n      recovery: OutboundRecovery.permanentLookup(() => this.mcp.call("write_doc")),\n    });\n  }\n}\n@Channel({ name: "bad-mcp-channel", target: Target, ttl: 1, deps: [MixedMcp] })\nexport class BadMcpChannel {\n  constructor(private readonly mcp: MixedMcp) {}\n  send() { return 1; }\n  poll(dyn: "read_doc" | "write_doc") { void this.mcp.call("write_doc"); return this.mcp.call(dyn); }\n}\nclass Target {}\n`,
      }),
    ).toEqual([
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadIdempotentMcpAction",
      "effect.unprotected-write BadMcpChannel",
      "effect.unprotected-write BadMcpChannel",
    ]);
  });
});

describe("#1620 [effect.simulate-writes]: a simulate reads only", () => {
  const STEP =
    'import { Tool, Action, Injectable, Idempotency } from "@agboss/core";\n@Injectable({ effect: "writes-db" })\nexport class Writer { insert(x: string) { return x; } }\n@Injectable({ effect: "reads" })\nexport class Reader { find(x: string) { return x; } }\n';

  it("AC3: a write reached from simulate() is a finding; a read is not", () => {
    expect(
      findingsOf({
        "src/a.tool.ts": `${STEP}@Tool({ name: "bad-tool", effect: "idempotent", deps: [Idempotency, Writer, Reader] })\nexport class BadTool {\n  constructor(private readonly idempotency: Idempotency, private readonly writer: Writer, private readonly reader: Reader) {}\n  async execute() { await this.idempotency.runOnce({ name: "n", ttl: 1, execute: () => this.writer.insert("a") }); }\n  simulate() { this.reader.find("a"); this.writer.insert("a"); }\n}\n@Tool({ name: "good-tool", effect: "idempotent", deps: [Idempotency, Writer, Reader] })\nexport class GoodTool {\n  constructor(private readonly idempotency: Idempotency, private readonly writer: Writer, private readonly reader: Reader) {}\n  async execute() { await this.idempotency.runOnce({ name: "n", ttl: 1, execute: () => this.writer.insert("a") }); }\n  simulate() { return this.reader.find("a"); }\n}\n`,
      }).filter((one) => one.startsWith("effect.simulate-writes")),
    ).toEqual(["effect.simulate-writes BadTool"]);
  });

  it("AC3: Idempotency inside simulate(), and a write in an Idempotency simulate callback, are findings", () => {
    expect(
      findingsOf({
        "src/a.action.ts": `${STEP}@Action({ timeout: 30000, effect: "idempotent", deps: [Idempotency, Writer, Reader] })\nexport class Nested {\n  constructor(private readonly idempotency: Idempotency, private readonly writer: Writer, private readonly reader: Reader) {}\n  async execute() {\n    await this.idempotency.runOnce({ name: "n", ttl: 1, execute: () => this.writer.insert("a"), simulate: () => this.writer.insert("b") });\n    await this.idempotency.runOnce({ name: "m", ttl: 1, execute: () => this.writer.insert("a"), simulate: () => this.reader.find("b") });\n  }\n  async simulate() { await this.idempotency.runOnce({ name: "x", ttl: 1, execute: () => 1 }); }\n}\n`,
      }).filter((one) => one.startsWith("effect.simulate-writes")),
    ).toEqual(["effect.simulate-writes Nested", "effect.simulate-writes Nested"]);
  });
});
