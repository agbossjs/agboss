/**
 * The one place that says whether a remote's answer proves that nothing ran (#1619): over the status
 * and the body, for A2A (both bindings) and MCP alike. Only a rejection the protocol itself defines
 * is a proof; what a gateway or a proxy on the way may answer never is — the peer may have acted.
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
  isNotExecutedAnswer({ binding, status, body, requestId: ID, isStream: false, ...more });

describe.each(RPC_BINDINGS)("%s: a JSON-RPC error of this request", (binding) => {
  it.each([-32700, -32600, -32601, -32602])("%i comes before anything runs", (code) => {
    for (const status of [200, ...REFUSING]) expect(isProof(binding, status, rpc(code))).toBe(true);
  });

  it.each(NEVER)("under a status %i it proves nothing", (status) => {
    expect(isProof(binding, status, rpc(-32602))).toBe(false);
  });

  it.each([-32603, -32000, -32001, -32002, -32006, -32008, -32009, -32099, 0, 400, 401])(
    "%i may come after the work",
    (code) => {
      for (const status of [200, 400, 404, 422])
        expect(isProof(binding, status, rpc(code))).toBe(false);
    },
  );

  it("after a stream has begun it may come after the work", () => {
    expect(isProof(binding, 200, rpc(-32602), { isStream: true })).toBe(false);
    expect(isProof(binding, 400, rpc(-32602), { isStream: true })).toBe(false);
  });

  it("the answer to another request proves nothing of this one", () => {
    expect(isProof(binding, 200, rpc(-32602, ID + 1))).toBe(false);
    expect(isProof(binding, 200, rpc(-32602, String(ID)))).toBe(false);
    expect(isProof(binding, 200, rpc(-32602, undefined), { requestId: undefined })).toBe(false);
  });

  it("a null id is taken only where the peer could not read one: -32700, -32600", () => {
    expect(isProof(binding, 200, rpc(-32700, null))).toBe(true);
    expect(isProof(binding, 400, rpc(-32600, null))).toBe(true);
    expect(isProof(binding, 200, rpc(-32601, null))).toBe(false);
    expect(isProof(binding, 200, rpc(-32602, null))).toBe(false);
    // the request had no id to answer: it was a notification, not the call
    expect(isProof(binding, 400, rpc(-32600, null), { requestId: undefined })).toBe(false);
  });
});

describe("the refusals only A2A defines", () => {
  it.each([-32004, -32005])("%i is a refusal of an A2A agent, not of an MCP server", (code) => {
    expect(isProof("a2a-json-rpc", 200, rpc(code))).toBe(true);
    expect(isProof("mcp", 200, rpc(code))).toBe(false);
  });

  it.each(["INVALID_PARAMS", "UNSUPPORTED_OPERATION", "CONTENT_TYPE_NOT_SUPPORTED"])(
    "HTTP+JSON: %s of the protocol's own domain",
    (reason) => {
      for (const status of REFUSING) expect(isProof("a2a-rest", status, rest(reason))).toBe(true);
      for (const status of [200, ...NEVER])
        expect(isProof("a2a-rest", status, rest(reason))).toBe(false);
      expect(isProof("a2a-rest", 400, rest(reason), { isStream: true })).toBe(false);
    },
  );

  it.each(["TASK_NOT_FOUND", "INVALID_AGENT_RESPONSE", "VERSION_NOT_SUPPORTED", "API_KEY_INVALID"])(
    "HTTP+JSON: %s proves nothing",
    (reason) => {
      expect(isProof("a2a-rest", 400, rest(reason))).toBe(false);
    },
  );

  it("one binding's body never answers the other's request", () => {
    expect(isProof("a2a-rest", 400, rpc(-32602))).toBe(false);
    expect(isProof("a2a-json-rpc", 400, rest("INVALID_PARAMS"))).toBe(false);
    expect(isProof("mcp", 400, rest("INVALID_PARAMS"))).toBe(false);
  });
});

describe("the refusals of an AGBoss listener, made before it reads the request as a call", () => {
  it.each([
    ["a2a.body-too-large", 413],
    ["mcp.body-not-json", 400],
    ["mcp.session-not-found", 404],
    ["mcp.not-found", 404],
  ])("%s with its own status %i", (code, status) => {
    const body = { code, error: "refused" };
    expect(isProof("mcp", status, body)).toBe(true);
    expect(isProof("mcp", 401, body)).toBe(false);
    expect(isProof("mcp", 422, body)).toBe(false);
    expect(isProof("mcp", status, { code })).toBe(false);
  });

  it.each([
    ["a2a.caller-unauthenticated", 401],
    ["a2a.caller-forbidden", 403],
    ["mcp.caller-anonymous", 403],
    ["mcp.listener-failed", 503],
    ["limit.mesh-loop", 409],
  ])("%s (%i) is no proof", (code, status) => {
    expect(isProof("a2a-json-rpc", status, { code, error: "refused" })).toBe(false);
  });
});

describe("what a gateway, a proxy or nobody answered", () => {
  const LOOKALIKES: readonly (readonly [string, unknown])[] = [
    ["an HTML page or an empty body (no JSON)", undefined],
    ["null", null],
    ["a text", "Bad Request"],
    ["a number", -32602],
    ["an empty object", {}],
    ["an array of an answer", [rpc(-32602)]],
    ["a proxy's error object", { error: { code: 400, message: "Bad Request" } }],
    ["a proxy's REST error", { error: { code: 400, status: "INVALID_ARGUMENT", details: [] } }],
    ["another API's ErrorInfo", rest("INVALID_PARAMS", "googleapis.com")],
    ["a code with no jsonrpc", { id: ID, error: { code: -32602, message: "x" } }],
    ["another jsonrpc version", { jsonrpc: "1.0", id: ID, error: { code: -32602 } }],
    ["a code that is a text", rpc("-32602")],
    ["a code at the top", { jsonrpc: "2.0", id: ID, code: -32602 }],
    ["an error that is a text", { jsonrpc: "2.0", id: ID, error: "-32602" }],
    ["an error that is null", { jsonrpc: "2.0", id: ID, error: null }],
    ["a result beside the error", { ...(rpc(-32602) as object), result: {} }],
    ["an unknown AGBoss-like code", { code: "gateway.bad-request", error: "x" }],
    ["details that are no list", { error: { code: 400, details: { reason: "INVALID_PARAMS" } } }],
    ["details of nothing", { error: { code: 400, details: [null, "INVALID_PARAMS"] } }],
  ];

  it.each(LOOKALIKES)("%s is no proof, whatever the status and the binding", (_name, body) => {
    for (const binding of ["a2a-json-rpc", "a2a-rest", "mcp"] as const)
      for (const status of [200, ...REFUSING, ...NEVER])
        expect([binding, status, isProof(binding, status, body)]).toEqual([binding, status, false]);
  });
});
