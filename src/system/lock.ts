import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CLIError } from "../utils/errors.js";
import { stateDir } from "./state.js";

const TIMEOUT_SECONDS = 10;
const LOCKF = "/usr/bin/lockf";
const SHELL = "/bin/sh";

// The sleep switch runs in the shell that owns the flock, never in this
// process: if the CLI is killed mid-pmset, the shell stays blocked until pmset
// returns, so the kernel cannot hand the lock to anyone else first.
export const DEFAULT_SLEEP_COMMAND = [
  "/usr/bin/sudo",
  "-n",
  "/usr/bin/pmset",
  "-a",
  "disablesleep",
];

// READY once the lock is held, then one reply per command. The switch value is
// the only thing appended, and the command itself arrives as positional
// arguments, so the script text stays fixed.
export const HOLDER_SCRIPT = `printf 'READY\\n'
while IFS= read -r line; do
  case "$line" in
    SLEEP:0) "$@" 0 >/dev/null 2>&1; printf 'DONE:%s\\n' "$?" ;;
    SLEEP:1) "$@" 1 >/dev/null 2>&1; printf 'DONE:%s\\n' "$?" ;;
    QUIT) break ;;
    *) printf 'DONE:2\\n' ;;
  esac
done
`;

export function lockPath(): string {
  return join(stateDir(), "awake.lock");
}

export type RunLocked = <T>(run: () => Promise<T>) => Promise<T>;

export interface LockSession {
  /** Runs the sleep switch inside the lock holder; resolves to its exit code. */
  sleep(disabled: boolean): Promise<number>;
}

let current: LockSession | null = null;

/** The lock the current critical section holds, if any. */
export function currentLock(): LockSession | null {
  return current;
}

// Hooks that must run before the lock is released, e.g. stopping a child process
// that is still mutating machine state.
const beforeRelease: Array<() => void> = [];

export function registerBeforeRelease(fn: () => void): void {
  beforeRelease.push(fn);
}

function runBeforeRelease(): void {
  for (const hook of beforeRelease) {
    try {
      hook();
    } catch {}
  }
}

export interface LockOptions {
  timeoutSeconds?: number;
  /** Test seam: replaces the `lockf` holder. */
  lock?: RunLocked;
  /** argv prefix run for SLEEP:0/1; the switch value is appended. */
  sleepCommand?: string[];
}

function busy(): CLIError {
  return new CLIError("Another awake command is still running.", {
    code: "busy",
    hint: "wait a moment and run it again",
  });
}

interface Reader {
  next(): Promise<string>;
}

function createReader(stream: NodeJS.ReadableStream): Reader {
  let buffer = "";
  let closed = false;
  const lines: string[] = [];
  const waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];

  const flush = () => {
    let at = buffer.indexOf("\n");
    while (at >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
      else lines.push(line);
      at = buffer.indexOf("\n");
    }
  };

  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    flush();
  });
  stream.on("error", () => {});
  stream.on("close", () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter.reject(busy());
  });

  return {
    next(): Promise<string> {
      const line = lines.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (closed) return Promise.reject(busy());
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
}

/**
 * Mutual exclusion through `lockf(1)`: the kernel owns the flock and drops it
 * when the holder exits, so there is no stale lock to recover. The holder also
 * runs the sleep switch, which keeps that switch inside the lock even if this
 * process disappears.
 */
export function lockfLock(opts: LockOptions = {}): RunLocked {
  const timeoutSeconds = opts.timeoutSeconds ?? TIMEOUT_SECONDS;
  const sleepCommand = opts.sleepCommand ?? DEFAULT_SLEEP_COMMAND;

  return async (run) => {
    const path = lockPath();
    mkdirSync(stateDir(), { recursive: true });

    const holder = spawn(
      LOCKF,
      [
        "-t",
        String(timeoutSeconds),
        path,
        SHELL,
        "-c",
        HOLDER_SCRIPT,
        "awake-lock",
        ...sleepCommand,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    holder.stdin?.on("error", () => {});
    holder.stderr?.on("error", () => {});

    const closed = new Promise<number>((resolve) => {
      holder.once("close", (code) => resolve(code ?? 1));
    });

    await new Promise<void>((resolve, reject) => {
      holder.once("spawn", () => resolve());
      holder.once("error", (error) =>
        reject(
          new CLIError(`Could not start ${LOCKF}: ${error.message}`, {
            code: "lock_unavailable",
          }),
        ),
      );
    });

    const reader = createReader(holder.stdout as NodeJS.ReadableStream);
    const ready = await reader.next().catch(() => {
      throw busy();
    });
    if (ready !== "READY") throw busy();

    const session: LockSession = {
      async sleep(disabled: boolean): Promise<number> {
        holder.stdin?.write(`SLEEP:${disabled ? 1 : 0}\n`);
        const reply = await reader.next();
        if (!reply.startsWith("DONE:")) {
          throw new CLIError(
            `Unexpected reply from the lock holder: ${reply}`,
            { code: "lock_protocol" },
          );
        }
        return Number(reply.slice("DONE:".length));
      },
    };

    current = session;
    try {
      return await run();
    } finally {
      current = null;
      // Children of this process first, then let the holder finish and exit.
      runBeforeRelease();
      try {
        holder.stdin?.write("QUIT\n");
      } catch {}
      holder.stdin?.end();
      const backstop = setTimeout(() => holder.kill("SIGKILL"), 2000);
      await closed;
      clearTimeout(backstop);
    }
  };
}

export async function withLock<T>(
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const run = opts.lock ?? lockfLock(opts);
  return run(fn);
}
