import type { ProfileSelection } from "../../config/profile-names.js";

/** What a fork is started with: its child, the entry module and the profiles of the instance. */
export interface ForkSpec {
  /** The entry module (`@Application({ isolatedWorker: { entry } })`). */
  readonly entry: string;
  readonly tenantId: string;
  readonly executionId: string;
  /** The profiles `createApp({ profile })` named, as given; absent = the default one. */
  readonly profile?: ProfileSelection | undefined;
  /** The temporary SQLite file the instance's database is (`SqliteDriver.inMemory()`): the fork opens the same one. */
  readonly databasePath?: string | undefined;
  /** The build manifest its parent was checked with (#1758): the fork is checked against the same one. `null`: its parent was held to none. */
  readonly manifestPath?: string | null | undefined;
}

/** One started process. */
export interface ForkHandle {
  /** Resolves, never rejects, once the process is gone (it exited, or could not start). */
  readonly exited: Promise<void>;
  /** Asks it to stop gracefully (SIGTERM): its application closes, its child stays `Running`. */
  terminate(): void;
  /** The same for the process and everything it started: one that hangs may leave them behind. */
  terminateGroup(): void;
  /** Ends it and everything it started, now (SIGKILL). */
  kill(): void;
  /** The process has its step slot again, asked for after its wait number `wait`: its next step may start. */
  grant(wait: number): void;
  /** Asks whether it still works: `ForkListener.onAnswer` hears it if so. */
  ask(): void;
}

/** What a process tells its supervisor. */
export interface ForkListener {
  /** Its run begins to wait for its own children, for the `wait`th time, or that wait is over: it asks for a slot (`ForkHandle.grant`). */
  onWaiting(isWaiting: boolean, wait: number): void;
  /** It claimed its child, as `instanceId`. */
  onClaimed(instanceId: string): void;
  /** Its child's pass is over, or there was nothing to claim: it closes. */
  onEnded(): void;
  /** Its answer to `ForkHandle.ask`. */
  onAnswer(): void;
}

/** Starts a process for `spec`: a child process in production, a recorder in a test. */
export type ForkLauncher = (spec: ForkSpec, listener: ForkListener) => ForkHandle;
