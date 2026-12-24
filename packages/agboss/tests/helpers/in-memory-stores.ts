/**
 * A test of an application that lists stores says which ones it runs on (#1625, tests/setup/named-storage.ts): the listed
 * ones, `storage: "listed"`, or these, in memory: `testWith(App, { ...IN_MEMORY_STORES, instances: 2 })`.
 */
export const IN_MEMORY_STORES = { storage: undefined } as const;
