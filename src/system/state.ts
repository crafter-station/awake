import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AwakeState {
  // Identifies the session a timer was armed for. A timer that fires after a
  // newer session replaced it sees a different token and does nothing.
  token?: string;
  enabled_at: string;
  until: string | null;
}

export function stateDir(): string {
  return (
    process.env.AWAKE_STATE_DIR ??
    join(homedir(), "Library", "Application Support", "awake")
  );
}

export function logFile(): string {
  return join(stateDir(), "awake.log");
}

function stateFile(): string {
  return join(stateDir(), "state.json");
}

export function readState(): AwakeState | null {
  try {
    const raw = readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw) as AwakeState;
    if (typeof parsed.enabled_at !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeState(state: AwakeState): void {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  // Write then rename, so a reader never sees a half-written session and a
  // crash mid-write leaves the previous one intact.
  const temp = join(dir, `.state.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temp, stateFile());
  } finally {
    rmSync(temp, { force: true });
  }
}

export function clearState(): void {
  rmSync(stateFile(), { force: true });
}
