/** What a test of the lease alone does about a lost holder (#1850): nothing, for no tree has a step under way here. */
export const NO_LOSS = { onLost: (): Promise<void> => Promise.resolve() } as const;
