import type { ServerResponse } from "node:http";

/**
 * What the control plane answers (#1626): `{ ok: true, data }`, or `{ ok: false, error: { code, message } }` — the
 * message a fixed text of the plane's own, never a value of the request, a token or a store's error.
 */

/** What a refusal carries besides its status, code and text. */
export interface RefusalFacts {
  /** The change was asked for and failed later: it may have been made, in whole or in part. The client is told. */
  readonly mayHaveRun?: boolean;
  /** The error it stands for, for the host's `onError`; never on the wire. */
  readonly cause?: unknown;
  /** The open pauses in the way, for a caller who may hold a pause's id: it is the right to answer it. */
  readonly pauseIds?: readonly string[] | undefined;
}

/** A request the plane refuses, with the status, code and text it answers. */
export class ControlPlaneRefusal extends Error {
  readonly mayHaveRun: boolean;
  readonly pauseIds: readonly string[] | undefined;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    { mayHaveRun = false, cause, pauseIds }: RefusalFacts = {},
  ) {
    super(message, cause === undefined ? {} : { cause });
    this.mayHaveRun = mayHaveRun;
    this.pauseIds = pauseIds;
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

/** The answer of a refusal: a change that may have run says so, and the pauses in the way are named to who may answer them. */
export const sendRefusal = (res: ServerResponse, refusal: ControlPlaneRefusal): void => {
  const { status, code, message, mayHaveRun, pauseIds } = refusal;
  sendJson(res, status, {
    ok: false,
    error: {
      ...{ code, message },
      ...(mayHaveRun ? { mayHaveRun } : {}),
      ...(pauseIds === undefined ? {} : { pauseIds }),
    },
  });
};
