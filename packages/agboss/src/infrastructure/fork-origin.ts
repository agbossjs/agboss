/**
 * The tree a live fork was made from (#1621): its root, and the owner and thread its record names. The claim of the fork keeps
 * them on the source's fence row where that has none, so an erasure by either finds the source and, through it, the fork.
 */
export interface ForkOrigin {
  readonly rootExecutionId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
}
