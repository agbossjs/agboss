/**
 * The one place that says whether a remote's answer proves that nothing ran (#1619): over the status
 * and the body, for A2A (both bindings) and MCP alike. Only an answer given before the request was read
 * as a call is a proof; an error under its own id, or what a gateway may answer, never is.
 */
import { describe, expect, it } from "vitest";
import {
  isNotExecutedAnswer,
  type AnswerBinding,
  type RemoteAnswer,
} from "../../src/mesh/remote-answer.js";

const ID = 7;
const RPC_BINDINGS = ["a2a-json-rpc", "mcp"] as const;
const REFUSING = [400, 404, 405, 413, 415, 422];
const NEVER = [
  201, 202, 204, 301, 302, 307, 401, 402, 403, 406, 407, 408, 409, 410, 412, 423, 425, 428, 429,
  431, 451, 499, 500, 501, 502, 503, 504, 511, 520, 524,
];

const rpc = (code: unknown, id: unknown = ID): unknown => ({
  jsonrpc: "2.0",
  id,
  error: { code, message: "refused" },
});

const rest = (reason: string, domain = "a2a-protocol.org"): unknown => ({
  error: {
    code: 400,
    status: "INVALID_ARGUMENT",
    message: "refused",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain }],
  },
});

const isProof = (
  binding: AnswerBinding,
  status: number,
  body: unknown,
  more: Partial<RemoteAnswer> = {},
): boolean =>
  isNotExecutedAnswer({
    binding,
    status,
    body,
    requestId: ID,
    isStream: false,
    isAGBossPeer: false,
    ...more,
  });

describe.each(RPC_BINDINGS)("%s: a JSON-RPC error", (binding) => {
  it.each([-32700, -32600])(
    "%i under a null id: the server could not read the request, so nothing ran",
    (code) => {
      for (const status of [200, ...REFUSING])
        expect(isProof(binding, status, rpc(code, null))).toBe(true);
      for (const status of NEVER) expect(isProof(binding, status, rpc(code, null))).toBe(false);
      expect(isProof(binding, 200, rpc(code, null), { isStream: true })).toBe(false);
      // the request had no id to answer: it was a notification, not the call
      expect(isProof(binding, 400, rpc(code, null), { requestId: undefined })).toBe(false);
    },
  );

  it.each([
    -32700, -32600, -32601, -32602, -32603, -32000, -32001, -32002, -32004, -32005, -32006, -32008,
    -32009, -32099, 0, 400, 401,
  ])("%i under the request's own id may come after the work", (code) => {
    for (const status of [200, ...REFUSING, ...NEVER])
      for (const isAGBossPeer of [true, false])
        expect(isProof(binding, status, rpc(code), { isAGBossPeer })).toBe(false);
  });

  it("the answer to another request, or another code under a null id, proves nothing", () => {
    for (const id of [ID + 1, String(ID), undefined, 0, ""])
      expect(isProof(binding, 200, rpc(-32700, id))).toBe(false);
    for (const code of [-32601, -32602, -32603, -32004, -32005])
      expect(isProof(binding, 200, rpc(code, null))).toBe(false);
  });
});

describe("A2A's HTTP+JSON binding", () => {
  it.each([
    "INVALID_PARAMS",
    "UNSUPPORTED_OPERATION",
    "CONTENT_TYPE_NOT_SUPPORTED",
    "TASK_NOT_FOUND",
    "VERSION_NOT_SUPPORTED",
  ])("%s may come after the work", (reason) => {
    for (const status of [200, ...REFUSING, ...NEVER])
      expect(isProof("a2a-rest", status, rest(reason), { isAGBossPeer: true })).toBe(false);
  });

  it("a JSON-RPC body never answers its request", () => {
    expect(isProof("a2a-rest", 400, rpc(-32700, null))).toBe(false);
  });
});

describe("the refusals of an AGBoss listener, made before it reads the request as a call", () => {
  const LISTENER: readonly (readonly [string, number, readonly AnswerBinding[]])[] = [
    ["a2a.body-too-large", 413, ["a2a-json-rpc", "a2a-rest"]],
    ["mcp.body-not-json", 400, ["mcp"]],
    ["mcp.session-not-found", 404, ["mcp"]],
    ["mcp.not-found", 404, ["mcp"]],
  ];

  it.each(LISTENER)("%s with its own status %i, on its own binding", (code, status, own) => {
    const body = { code, error: "refused" };
    const agboss = { isAGBossPeer: true };
    for (const binding of ["a2a-json-rpc", "a2a-rest", "mcp"] as const) {
      expect(isProof(binding, status, body, agboss)).toBe(own.includes(binding));
      expect(isProof(binding, 401, body, agboss)).toBe(false);
      expect(isProof(binding, 422, body, agboss)).toBe(false);
      expect(isProof(binding, status, { code }, agboss)).toBe(false);
      expect(isProof(binding, status, body, { ...agboss, isStream: true })).toBe(false);
      // anybody may write these words: from a peer that is no AGBoss application they are no proof
      expect(isProof(binding, status, body)).toBe(false);
    }
  });

  it.each([
    ["a2a.caller-unauthenticated", 401],
    ["a2a.caller-forbidden", 403],
    ["mcp.caller-anonymous", 403],
    ["mcp.listener-failed", 503],
    ["limit.mesh-loop", 409],
  ])("%s (%i) is no proof", (code, status) => {
    for (const binding of ["a2a-json-rpc", "mcp"] as const)
      expect(isProof(binding, status, { code, error: "refused" }, { isAGBossPeer: true })).toBe(
        false,
      );
  });
});

describe("what a gateway, a proxy or nobody answered", () => {
  const LOOKALIKES: readonly (readonly [string, unknown])[] = [
    ["an HTML page or an empty body (no JSON)", undefined],
    ["null", null],
    ["a text", "Bad Request"],
    ["a number", -32700],
    ["an empty object", {}],
    ["an array of an answer", [rpc(-32700, null)]],
    ["a proxy's error object", { error: { code: 400, message: "Bad Request" } }],
    ["a proxy's REST error", { error: { code: 400, status: "INVALID_ARGUMENT", details: [] } }],
    ["another API's ErrorInfo", rest("INVALID_PARAMS", "googleapis.com")],
    ["a code with no jsonrpc", { id: null, error: { code: -32700, message: "x" } }],
    ["another jsonrpc version", { jsonrpc: "1.0", id: null, error: { code: -32700 } }],
    ["a code that is a text", rpc("-32700", null)],
    ["a code at the top", { jsonrpc: "2.0", id: null, code: -32700 }],
    ["an error that is a text", { jsonrpc: "2.0", id: null, error: "-32700" }],
    ["an error that is null", { jsonrpc: "2.0", id: null, error: null }],
    ["a result beside the error", { ...(rpc(-32700, null) as object), result: {} }],
    ["an unknown AGBoss-like code", { code: "gateway.bad-request", error: "x" }],
    ["details that are no list", { error: { code: 400, details: { reason: "INVALID_PARAMS" } } }],
    ["details of nothing", { error: { code: 400, details: [null, "INVALID_PARAMS"] } }],
  ];

  it.each(LOOKALIKES)("%s is no proof, whatever the status and the binding", (_name, body) => {
    for (const binding of ["a2a-json-rpc", "a2a-rest", "mcp"] as const)
      for (const status of [200, ...REFUSING, ...NEVER])
        expect([binding, status, isProof(binding, status, body, { isAGBossPeer: true })]).toEqual([
          binding,
          status,
          false,
        ]);
  });
});
