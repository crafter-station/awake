import { afterAll, afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIError } from "../utils/errors.js";
import {
  currentLock,
  lockPath,
  registerBeforeRelease,
  withLock,
} from "./lock.js";

const root = mkdtempSync(join(tmpdir(), "awake-lock-"));
process.env.AWAKE_STATE_DIR = root;

const fixture = join(import.meta.dir, "lock-holder.ts");
const holders: ChildProcess[] = [];

afterEach(async () => {
  for (const child of holders.splice(0)) {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve());
    });
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await pause(20);
  }
}

function startHolder(
  options: { marker: string; holdMs: number; sleepCommand?: string[] },
): ChildProcess {
  const child = spawn(process.execPath, [fixture], {
    env: {
      ...process.env,
      AWAKE_STATE_DIR: root,
      AWAKE_HOLD_MARKER: options.marker,
      AWAKE_HOLD_MS: String(options.holdMs),
      ...(options.sleepCommand
        ? { AWAKE_SLEEP_COMMAND: JSON.stringify(options.sleepCommand) }
        : {}),
    },
    stdio: "ignore",
  });
  holders.push(child);
  return child;
}

test("lives in the state directory", () => {
  expect(lockPath()).toBe(join(root, "awake.lock"));
});

test("serializes overlapping critical sections", async () => {
  const events: string[] = [];

  const first = withLock(async () => {
    events.push("first:start");
    await pause(60);
    events.push("first:end");
  });

  const second = withLock(async () => {
    events.push("second:start");
    await pause(10);
    events.push("second:end");
  });

  await Promise.all([first, second]);

  expect(events).toEqual([
    "first:start",
    "first:end",
    "second:start",
    "second:end",
  ]);
});

test("releases the lock when the critical section throws", async () => {
  await expect(
    withLock(async () => {
      throw new CLIError("boom", { code: "test" });
    }),
  ).rejects.toThrow("boom");

  const ran = await withLock(async () => "ran", { timeoutSeconds: 5 });
  expect(ran).toBe("ran");
});

test("a second process cannot take a held lock", async () => {
  const marker = join(root, "held-a");
  startHolder({ marker, holdMs: 30_000 });
  await waitForFile(marker);

  const error = await withLock(async () => "never", { timeoutSeconds: 1 }).catch(
    (caught: unknown) => caught,
  );

  expect(error).toBeInstanceOf(CLIError);
  expect((error as CLIError).code).toBe("busy");
});

test("the kernel drops the lock when the holder is killed", async () => {
  const marker = join(root, "held-b");
  const holder = startHolder({ marker, holdMs: 30_000 });
  await waitForFile(marker);

  holder.kill("SIGKILL");
  await new Promise<void>((resolve) => holder.once("close", () => resolve()));

  const started = Date.now();
  const ran = await withLock(async () => "ran", { timeoutSeconds: 5 });
  expect(ran).toBe("ran");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("runs release hooks before it lets go of the lock", async () => {
  const events: string[] = [];
  registerBeforeRelease(() => events.push("hook"));

  await withLock(async () => {
    events.push("work");
  });
  expect(events).toEqual(["work", "hook"]);

  events.length = 0;
  await expect(
    withLock(async () => {
      throw new CLIError("boom", { code: "test" });
    }),
  ).rejects.toThrow("boom");
  expect(events).toEqual(["hook"]);
});

test("runs the sleep switch inside the holder that owns the lock", async () => {
  const code = await withLock(
    async () => {
      const session = currentLock();
      expect(session).not.toBeNull();
      return session?.sleep(true);
    },
    { sleepCommand: ["/usr/bin/true"] },
  );

  expect(code).toBe(0);
});

test("reports the switch's own exit code", async () => {
  const code = await withLock(async () => currentLock()?.sleep(false), {
    sleepCommand: ["/usr/bin/false"],
  });

  expect(code).toBe(1);
});

test("keeps the lock while an in-flight switch finishes after the holder dies", async () => {
  const marker = join(root, "inflight");
  const holder = startHolder({
    marker,
    holdMs: 30_000,
    sleepCommand: ["/bin/sh", "-c", "/bin/sleep 2.5"],
  });
  await waitForFile(marker);
  // Let the sleep command start inside the holder, then kill the CLI that owns it.
  await pause(250);

  holder.kill("SIGKILL");
  await new Promise<void>((resolve) => holder.once("close", () => resolve()));

  // Still held: the shell is blocked on the switch, not on stdin.
  await expect(
    withLock(async () => "never", { timeoutSeconds: 1 }),
  ).rejects.toThrow(CLIError);

  const started = Date.now();
  const ran = await withLock(async () => "ran", { timeoutSeconds: 10 });
  expect(ran).toBe("ran");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("ignores noise the switch prints on stdout", async () => {
  const code = await withLock(async () => currentLock()?.sleep(true), {
    // A switch that impersonates the protocol on stdout and still fails.
    sleepCommand: ["/bin/sh", "-c", "printf 'DONE:0\\n'; exit 1"],
  });

  expect(code).toBe(1);
});
