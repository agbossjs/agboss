import { createHash } from "node:crypto";
import {
  formatTraceparent,
  parseTraceparent,
  spanIdOfStep,
  traceIdOfRoot,
} from "../tracing/w3c-trace-context.js";
import { currentFrame, rootFactsOf, type Frame } from "../flow/context/frame.js";
import { amountOf, isoDurationOf } from "./mesh-durations.js";
import { ENVELOPE_LIFETIME } from "./mesh-defaults.js";
import type { MeshEnvelope } from "./mesh-envelope.js";
import { encodeMeshEnvelope } from "./mesh-envelope-codec.js";
import { contextMeshSettingsOf, signingKeyOf, type MeshSettings } from "./mesh-settings.js";

/**
 * What an AGBoss client sends with a call made inside an execution (#398): the envelope, a W3C
 * `traceparent` and the step's idempotency key. With the application's `mesh.signingKey` the
 * envelope is signed (EdDSA) and binds `bodyHash`, `issuedAt` and `expiresIn`; it claims what the
 * execution may still spend and how long the call may take. Outside an execution's frame (a script,
 * a test's `new A2AClient(…)`), or in a frame without a call chain, nothing.
 */
export interface OutboundMesh {
  /** The envelope, encoded (the mesh extension's `envelope` / `_meta["agboss.dev/mesh"]`). */
  readonly envelope: string;
  /**
   * The W3C `traceparent` of the call (#1611): the calling step's own span (its `Frame.trace`, the active
   * OpenTelemetry span's when tracing is on), else derived from its root execution and its idempotency key.
   */
  readonly traceparent: string;
  /** The sanitized W3C `tracestate` of that span; absent when it has none. */
  readonly tracestate?: string | undefined;
  /** `executionContext.step.idempotencyKey` of the call (MCP `_meta.callId`). */
  readonly idempotencyKey: string;
  /** `sha256:<hex>` of the body sent: what the receiver's run report must name. */
  readonly bodyHash: string;
}

/** `sha256:<hex>` of a request's body as sent. */
export const bodyHashOf = (body: string): string =>
  `sha256:${createHash("sha256").update(body).digest("hex")}`;

/** The budget the calling execution has left: its dollars and its tokens, each only when it has that cap (#1318). */
function budgetClaimOf(frame: Frame): Pick<MeshEnvelope, "budget"> {
  const call = frame.services.meshCall;
  // a tool call's, else the step's own (#810: an action's remote call passes its budget down too)
  const left = call === undefined ? frame.services.remainingBudget?.() : call.remainingBudget();
  const leftTokens =
    call === undefined ? frame.services.remainingTokens?.() : call.remainingTokens?.();
  if (left === undefined && leftTokens === undefined) return {};
  const dollars = left === undefined ? {} : { remaining: amountOf(left), currency: "USD" as const };
  const tokens =
    leftTokens === undefined ? {} : { remainingTokens: Math.max(0, Math.floor(leftTokens)) };
  return { budget: { ...dollars, ...tokens } };
}

/** The envelope's claims of what the calling execution has left: budget and time. */
function claimsOf(frame: Frame, now: Date): Pick<MeshEnvelope, "budget" | "deadline"> {
  const call = frame.services.meshCall;
  // Stryker disable next-line StringLiteral: equivalent: `Date.parse` of any text that is no date is NaN, as of the empty one
  const deadlineAt = call?.deadlineAt.getTime() ?? Date.parse(frame.execution.deadline?.at ?? "");
  return {
    ...budgetClaimOf(frame),
    ...(Number.isNaN(deadlineAt)
      ? {}
      : { deadline: { remaining: isoDurationOf(deadlineAt - now.getTime()) } }),
  };
}

/** How long what the application signs is valid: its `@Mesh({ envelopeTtl })`, else 60 s. */
const envelopeTtlOf = (settings: { readonly envelopeTtl: number } | undefined): number =>
  settings?.envelopeTtl ?? ENVELOPE_LIFETIME;

/**
 * The envelope addressed to `audience` — and, for a peer with `propagateTenant`, carrying the
 * execution's tenant (the receiver checks it against the tenant its HTTP header signed).
 */
function addressedOf(
  built: MeshEnvelope,
  audience: string | undefined,
  settings: { readonly peers: MeshSettings["peers"] } | undefined,
  frame: Frame,
): MeshEnvelope {
  if (audience === undefined) return built;
  const propagate = settings?.peers.get(audience)?.propagateTenant === true;
  return {
    ...built,
    audience,
    ...(propagate ? { tenantId: frame.execution.tenant.tenantId } : {}),
  };
}

/** The envelope of a call made in `frame`; `undefined` when its tree has no call chain. */
function envelopeOf(
  frame: Frame,
  bodyHash: string,
  now: Date,
  ttl: number,
): MeshEnvelope | undefined {
  const { execution, step } = frame;
  const root = rootFactsOf(execution);
  if (root.mesh === undefined) return undefined;
  const parentExecutionId = execution.parent?.execution.executionId;
  const tool = frame.services.meshCall?.tool;
  return {
    schema: 1,
    issuer: execution.tenant.application.name,
    origin: {
      rootExecutionId: root.executionId,
      executionId: execution.executionId,
      ...(parentExecutionId === undefined ? {} : { parentExecutionId }),
      workflow: { name: execution.workflow.name, version: execution.workflow.version },
      step: {
        component: step.component.name,
        idempotencyKey: step.idempotencyKey,
        ...(tool === undefined ? {} : { tool }),
      },
    },
    callChain: root.mesh.chain,
    issuedAt: now.toISOString(),
    expiresIn: isoDurationOf(ttl),
    bodyHash,
    ...claimsOf(frame, now),
  };
}

/**
 * What a call made now with `body` carries: from the current execution frame, if one is open —
 * addressed to `audience` (#398 PR 3: the receiver's application, from the client's `target`).
 */
export const outboundMeshOf = (body: string, audience?: string): OutboundMesh | undefined =>
  outboundMeshOfHash(bodyHashOf(body), audience);

/**
 * What a call made now carries, its body already hashed (#809: an A2A message's canonical JSON
 * without its mesh entry, `meshBodyHashOf`); `undefined` outside a frame or without a call chain.
 * Signed with the application's `mesh.signingKey` only when it names its `audience` — without one
 * it is an unsigned claim: its chain checked by the receiver, nothing of it trusted.
 */
export function outboundMeshOfHash(bodyHash: string, audience?: string): OutboundMesh | undefined {
  const frame = currentFrame();
  if (frame === undefined || frame.isClosed()) return undefined;
  const settings = contextMeshSettingsOf(frame.execution.tenant.application);
  const now = settings?.clock.now() ?? new Date(0);
  const built = envelopeOf(frame, bodyHash, now, envelopeTtlOf(settings));
  if (built === undefined) return undefined;
  const envelope = addressedOf(built, audience, settings, frame);
  const call = traceOfCall(frame);
  // #809 security: signed only when addressed — an envelope with no audience is a claim anyone
  // could replay to another application as the caller's signed word (a confused deputy)
  const signingKey = audience === undefined ? undefined : signingKeyOf(settings);
  return {
    envelope: encodeMeshEnvelope(envelope, signingKey),
    traceparent: call.traceparent,
    ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
    idempotencyKey: frame.step.idempotencyKey,
    bodyHash,
  };
}

/** The call chain of the current frame's tree (its own hop last); `undefined` without one. */
export function currentCallChainOf(): MeshEnvelope["callChain"] | undefined {
  const frame = currentFrame();
  if (frame === undefined || frame.isClosed()) return undefined;
  return rootFactsOf(frame.execution).mesh?.chain;
}

/** What a call made in `frame` carries of its trace (#1611): the frame's own, else derived from its tree. */
export function traceOfCall(frame: Frame): {
  traceparent: string;
  tracestate?: string | undefined;
} {
  const { trace } = frame;
  if (trace !== undefined)
    return { traceparent: formatTraceparent(trace), tracestate: trace.tracestate };
  const root = rootFactsOf(frame.execution);
  const traceId = root.mesh?.traceId ?? traceIdOfRoot(root.executionId);
  return {
    traceparent: formatTraceparent({ traceId, spanId: spanIdOfStep(frame.step.idempotencyKey) }),
  };
}

/** The trace id of a W3C `traceparent` (version 00, not all zeros); `undefined` otherwise. */
export const traceIdOf = (traceparent: unknown): string | undefined =>
  parseTraceparent(traceparent)?.traceId;
