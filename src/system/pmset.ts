import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { CLIError, SetupRequiredError } from "../utils/errors.js";
import { currentLock, registerBeforeRelease } from "./lock.js";

const PMSET = "/usr/bin/pmset";
const SUDO = "/usr/bin/sudo";

interface Result {
  stdout: string;
  stderr: string;
  code: number;
}

// Every pmset child we started and that is still running. The lock calls this
// before it releases, so nothing we spawned can keep mutating the machine after
// another awake command is allowed in.
const active = new Set<ChildProcess>();

export function stopPmsetChildren(): void {
  for (const child of active) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  active.clear();
}

registerBeforeRelease(stopPmsetChildren);

function run(
  cmd: string,
  args: string[],
  allowFailure = false,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, (error, stdout, stderr) => {
      const code =
        error === null
          ? 0
          : typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 1;
      if (error && !allowFailure) {
        reject(
          new CLIError(
            `Command failed: ${cmd} ${args.join(" ")}\n${(stderr || error.message).trim()}`,
            { code: "command_failed" },
          ),
        );
        return;
      }
      resolve({ stdout, stderr, code });
    });
    active.add(child);
    child.once("close", () => active.delete(child));
    child.once("error", () => active.delete(child));
  });
}

// `pmset -g` only prints a SleepDisabled line when the override is active
// on recent macOS, so a missing line means sleep works normally.
export async function isSleepDisabled(): Promise<boolean> {
  const { stdout } = await run(PMSET, ["-g"]);
  return /SleepDisabled\s+1/.test(stdout);
}

// Runs inside the lock holder when there is one, so the switch outlives this
// process: a SIGKILL here still leaves the shell blocked on pmset, and the
// flock is only released once pmset has finished.
export async function setSleepDisabled(disabled: boolean): Promise<void> {
  const session = currentLock();

  if (session) {
    let code: number;
    try {
      code = await session.sleep(disabled);
    } catch {
      throw new SetupRequiredError();
    }
    if (code !== 0) throw new SetupRequiredError();
    return;
  }

  const result = spawnSync(SUDO, [
    "-n",
    PMSET,
    "-a",
    "disablesleep",
    disabled ? "1" : "0",
  ]);
  if (result.error || result.status !== 0) {
    throw new SetupRequiredError();
  }
}

export interface BatteryInfo {
  percent: number | null;
  on_ac: boolean;
  charging: boolean;
}

export async function getBattery(): Promise<BatteryInfo> {
  const { stdout } = await run(PMSET, ["-g", "batt"], true);
  const percentMatch = stdout.match(/(\d+)%/);
  return {
    percent: percentMatch?.[1] ? Number(percentMatch[1]) : null,
    on_ac: stdout.includes("'AC Power'"),
    // The state token follows "NN%; " - anchor to the separator so
    // "discharging" and "not charging" don't substring-match as charging.
    charging: /;\s*(charging|finishing charge|charged)\b/.test(stdout),
  };
}
