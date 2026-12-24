import type { ServerResponse } from "node:http";

/**
 * What the control plane answers (#1626): `{ ok: true, data }`, or `{ ok: false, error: { code, message } }` — the
 * message a fixed text of the plane's own, never a value of the request, a token or a store's error.
 */

/** The erasure request a failure is about, for a caller who may erase in its tenant: what `/erase/:jobId` is asked with. */
export interface FailedErasure {
  readonly jobId: string;
  /** The executions it failed at, the first ones, and how many there are. */
  readonly executionIds?: readonly string[];
  readonly total?: number;
}

/** What a refusal carries besides its status, code and text. */
export interface RefusalFacts {
  /** The change was asked for and failed later: it may have been made, in whole or in part. The client is told. */
  readonly mayHaveRun?: boolean;
  /** The error it stands for, for the host's `onError`; never on the wire. */
  readonly cause?: unknown;
  /** The open pauses in the way, for a caller who may hold a pause's id: it is the right to answer it. */
  readonly pauseIds?: readonly string[] | undefined;
  /** The unfinished erasure request, for a caller who may erase in its tenant. */
  readonly erasure?: FailedErasure | undefined;
}

/** A request the plane refuses, with the status, code and text it answers. */
export class ControlPlaneRefusal extends Error {
  readonly mayHaveRun: boolean;
  readonly pauseIds: readonly string[] | undefined;
  readonly erasure: FailedErasure | undefined;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    { mayHaveRun = false, cause, pauseIds, erasure }: RefusalFacts = {},
  ) {
    super(message, cause === undefined ? {} : { cause });
    this.mayHaveRun = mayHaveRun;
    this.pauseIds = pauseIds;
    this.erasure = erasure;
    this.name = "ControlPlaneRefusal";
  }
}

/** One JSON answer; no cache keeps it: it holds what only this caller may read. A body JSON cannot hold throws before anything is sent. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  const text = JSON.stringify(body);
  res
    .writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    })
    .end(text);
}

/** The answer of a read or a change that went through. */
export const sendData = (res: ServerResponse, data: unknown): void => {
  sendJson(res, 200, { ok: true, data });
};

/** The answer that refuses: its code and text only. */
export const sendError = (
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): void => {
  sendJson(res, status, { ok: false, error: { code, message } }, headers);
};

/** The answer of a refusal: a change that may have run says so; the pauses in the way are named to who may answer them, an unfinished erasure to who may erase. */
export const sendRefusal = (res: ServerResponse, refusal: ControlPlaneRefusal): void => {
  const { status, code, message, mayHaveRun, pauseIds, erasure } = refusal;
  const headers: Record<string, string> = status === 413 ? { connection: "close" } : {};
  if (status === 413) {
    res.once("finish", () => {
      if (!res.req.destroyed) res.req.destroy();
    });
  }
  sendJson(
    res,
    status,
    {
      ok: false,
      error: {
        ...{ code, message },
        ...(mayHaveRun ? { mayHaveRun } : {}),
        ...(pauseIds === undefined ? {} : { pauseIds }),
        ...erasure,
      },
    },
    headers,
  );
};
