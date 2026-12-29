import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What one served operation of a SQLite file has written, the steps it served after its own `await`s included (#1615). A busy
 * answer is tried again only while that is nothing, and what other operations wrote meanwhile says nothing of it.
 */
export interface OperationRows {
  /** The rows that stay: its own statements', and those of every operation served from inside it. */
  written: number;
  /** The operation that served it. */
  readonly within: OperationRows | undefined;
  /** It settled: what its context starts from now on belongs to the operation around it. */
  isOver: boolean;
}

/** The async context of the operations, one for every file. */
const operations = new AsyncLocalStorage<OperationRows>();

/** The operation the caller is a part of; asked where an operation is served, for one that waits in a queue runs in another's context. */
export function currentOperation(): OperationRows | undefined {
  let operation = operations.getStore();
  while (operation?.isOver === true) operation = operation.within;
  return operation;
}

/** An operation that starts inside `within`. */
export const operationWithin = (within: OperationRows | undefined): OperationRows => ({
  written: 0,
  within,
  isOver: false,
});

/** `work` as `operation`: what it serves, now or after an `await`, is a part of it. */
export const asOperation = <TValue>(operation: OperationRows, work: () => TValue): TValue =>
  operations.run(operation, work);

/** `rows` more that stay, of `operation` and of every operation around it. */
export function wrote(operation: OperationRows, rows: number): void {
  for (let one: OperationRows | undefined = operation; one !== undefined; one = one.within)
    one.written += rows;
}
