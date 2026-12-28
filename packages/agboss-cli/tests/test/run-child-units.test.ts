/**
 * In-process unit tests for `src/test/run-child.ts` with mocked `spawn` and fake timers (#1625, shard `cli-day2-test`).
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeStream {
  setEncoding: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

class FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout: FakeStream | null;
  stderr: FakeStream | null;
  send = vi.fn((_message: object, cb?: () => void) => {
    cb?.();
  });

  constructor(pid: number | undefined, withStreams = true) {
    super();
    this.pid = pid;
    const makeStream = (): FakeStream => {
      const stream: FakeStream = {
        setEncoding: vi.fn(),
        on: vi.fn(),
        destroy: vi.fn(),
      };
      stream.setEncoding.mockReturnValue(stream);
      stream.on.mockReturnValue(stream);
      return stream;
    };
    this.stdout = withStreams ? makeStream() : null;
    this.stderr = withStreams ? makeStream() : null;
  }
}

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args) as unknown,
}));

import { DRAIN_MS, runChild } from "../../src/test/run-child.js";

const withPlatform = (platform: NodeJS.Platform, run: () => Promise<void> | void) => {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  const restore = () => {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  };
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(restore);
    restore();
    return undefined;
  } catch (error) {
    restore();
    throw error;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("runChild unit branches", () => {
  it("passes platform-specific detached and windowsHide options and decodes streams as utf8", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(child);

    await withPlatform("win32", async () => {
      const done = runChild({
        argv: ["script.js"],
        cwd: "/app",
        env: {},
        timeoutMs: undefined,
        forward: () => undefined,
      });
      expect(spawnMock).toHaveBeenCalledWith(
        process.execPath,
        ["script.js"],
        expect.objectContaining({ detached: false, windowsHide: true }),
      );
      expect(child.stdout?.setEncoding).toHaveBeenCalledWith("utf8");
      expect(child.stderr?.setEncoding).toHaveBeenCalledWith("utf8");
      child.emit("exit", 0, null);
      expect(killSpy).toHaveBeenCalledWith(4242, "SIGKILL");
      child.emit("close", 0, null);
      await done;
    });
  });

  it("handles undefined pid and null stdout/stderr without throwing or calling process.kill", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeChild(undefined, false);
    spawnMock.mockReturnValueOnce(child);

    const done = runChild({
      argv: ["script.js"],
      cwd: "/app",
      env: {},
      timeoutMs: undefined,
      drainMs: 100,
      forward: () => undefined,
    });
    child.emit("exit", 0, null);
    vi.advanceTimersByTime(150);
    expect(killSpy).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    await done;
  });

  it("sends SIGTERM once during graceMs, clears pending kill timer on exit, and uses once abort listener", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(child);
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

    await withPlatform("linux", async () => {
      const done = runChild({
        argv: ["script.js"],
        cwd: "/app",
        env: {},
        timeoutMs: undefined,
        graceMs: 1000,
        forward: () => undefined,
        signal: controller.signal,
      });
      expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });

      controller.abort();
      process.emit("SIGHUP", "SIGHUP");
      expect(killSpy.mock.calls.filter(([, sig]) => sig === "SIGTERM")).toEqual([
        [-4242, "SIGTERM"],
      ]);

      // exit kills immediately and cancels the scheduled graceMs kill timer
      child.emit("exit", null, "SIGTERM");
      expect(killSpy.mock.calls.filter(([, sig]) => sig === "SIGKILL")).toHaveLength(1);
      vi.advanceTimersByTime(2000);
      expect(killSpy.mock.calls.filter(([, sig]) => sig === "SIGKILL")).toHaveLength(1);

      child.emit("close", null, "SIGTERM");
      await done;
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    });
  });

  it("clears timeout and draining timers on close and settles listeners on spawn error", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const first = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(first);

    const firstDone = runChild({
      argv: ["script.js"],
      cwd: "/app",
      env: {},
      timeoutMs: 500,
      drainMs: 250,
      forward: () => undefined,
    });
    first.emit("exit", 0, null);
    first.emit("close", 0, null);
    await firstDone;
    vi.advanceTimersByTime(1000);
    expect(killSpy).toHaveBeenCalledOnce();
    expect(first.stdout?.destroy).not.toHaveBeenCalled();
    expect(first.stderr?.destroy).not.toHaveBeenCalled();

    // spawn error calls settled(): removes listeners and clears timeout
    killSpy.mockClear();
    const failing = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(failing);
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const sighupBefore = process.listenerCount("SIGHUP");

    const failingDone = runChild({
      argv: ["script.js"],
      cwd: "/app",
      env: {},
      timeoutMs: 500,
      forward: () => undefined,
      signal: controller.signal,
    });
    failing.emit("error", new Error("ENOENT"));
    await expect(failingDone).rejects.toThrow("ENOENT");
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(process.listenerCount("SIGHUP")).toBe(sighupBefore);
    vi.advanceTimersByTime(1000);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("uses explicit drainMs when set and falls back to DRAIN_MS when undefined", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => true);
    const explicit = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(explicit);

    const explicitDone = runChild({
      argv: ["script.js"],
      cwd: "/app",
      env: {},
      timeoutMs: undefined,
      drainMs: 250,
      forward: () => undefined,
    });
    explicit.emit("exit", 0, null);
    vi.advanceTimersByTime(249);
    expect(explicit.stdout?.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(explicit.stdout?.destroy).toHaveBeenCalledOnce();
    explicit.emit("close", 0, null);
    await explicitDone;

    const defaulted = new FakeChild(4242);
    spawnMock.mockReturnValueOnce(defaulted);

    const defaultDone = runChild({
      argv: ["script.js"],
      cwd: "/app",
      env: {},
      timeoutMs: undefined,
      forward: () => undefined,
    });
    defaulted.emit("exit", 0, null);
    vi.advanceTimersByTime(DRAIN_MS - 1);
    expect(defaulted.stdout?.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(defaulted.stdout?.destroy).toHaveBeenCalledOnce();
    defaulted.emit("close", 0, null);
    await defaultDone;
  });
});
