/** Which pending calls `app.pendingOutboundCallsOf` reads (#825): a tenant's, a page of them. */
export interface PendingOutboundCallsQuery {
  readonly tenantId: string;
  /** How many at most: a whole number from 1 to 1000; default 100. */
  readonly limit?: number;
  /** The `next` of the page before; none → from the first. */
  readonly after?: string;
}
