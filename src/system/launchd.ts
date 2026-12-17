import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLIError } from "../utils/errors.js";
import { exec } from "../utils/exec.js";
import { stateDir } from "./state.js";

// Every session gets its own job: `<base>.<token>`. Two sessions therefore
// never share a plist, so retiring one can't unload the other's timer.
export const BASE_LABEL = "com.crafterstation.awake.autooff";
const LAUNCHCTL = "/bin/launchctl";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Lowercase only: macOS volumes are usually case-insensitive, so an uppercase
// variant of a live token would name the same plist as the real one.
const TOKEN_PATTERN = new RegExp(`^${UUID}$`);
// A job label is a session token, optionally followed by the retry id it was
// re-armed under: `<token>` or `<token>.<retryId>`. Nothing else can name a job.
const LABEL_PATTERN = new RegExp(`^${UUID}(?:\\.${UUID})?$`);

/** Tokens become filenames and job labels, so they are checked before use. */
export function assertToken(token: string): string {
  if (!TOKEN_PATTERN.test(token)) {
    throw new CLIError(`Invalid session token "${token}".`, {
      code: "invalid_token",
      hint: "run awake on again",
    });
  }
  return token;
}

export function assertLabel(label: string): string {
  if (!LABEL_PATTERN.test(label)) {
    throw new CLIError(`Invalid timer label "${label}".`, {
      code: "invalid_label",
      hint: "run awake on again",
    });
  }
  return label;
}

/** True when `label` belongs to `token`: the session itself or one of its retries. */
export function labelBelongsTo(label: string, token: string): boolean {
  if (!TOKEN_PATTERN.test(token)) return false;
  if (label === token) return true;
  return label.startsWith(`${token}.`) && LABEL_PATTERN.test(label);
}

export function labelFor(label: string): string {
  return `${BASE_LABEL}.${assertLabel(label)}`;
}

function launchAgents(): string {
  return join(homedir(), "Library", "LaunchAgents");
}

export function plistPathFor(labelToken: string): string {
  return join(launchAgents(), `${labelFor(labelToken)}.plist`);
}

/** The single-label plist written before per-session timers existed. */
export function legacyPlistPath(): string {
  return join(launchAgents(), `${BASE_LABEL}.plist`);
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// launchd calendar timers fire only at the start of a minute, and a missed
// match never re-fires (the next Month/Day/Hour/Minute match is a year out).
// So schedule the first whole minute at or after `until`; the --if-expired
// guard then sees now >= until and proceeds.
function fireDate(until: Date): Date {
  return new Date(Math.ceil(until.getTime() / 60_000) * 60_000);
}

// launchd starts jobs in `/`, so relative paths have to be resolved before they
// are written down. The same absolute directory feeds the env, the log and the
// job's own working assumptions.
function absoluteStateDir(): string {
  return resolve(stateDir());
}

function environmentBlock(dir: string): string {
  if (!process.env.AWAKE_STATE_DIR) return "";
  return `  <key>EnvironmentVariables</key>
  <dict>
    <key>AWAKE_STATE_DIR</key>
    <string>${xmlEscape(dir)}</string>
  </dict>
`;
}

export function buildPlist(
  until: Date,
  token: string,
  labelToken: string = token,
): string {
  assertToken(token);
  assertLabel(labelToken);
  // Re-run the exact same runtime + entrypoint that scheduled this job,
  // so it works for `bun run` in dev and the built dist alike.
  const runtime = process.execPath;
  const entry = resolve(process.argv[1] ?? "");
  const home = absoluteStateDir();
  const log = join(home, "awake.log");
  const fire = fireDate(until);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(labelFor(labelToken))}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(runtime)}</string>
    <string>${xmlEscape(entry)}</string>
    <string>off</string>
    <string>--if-expired</string>
    <string>--token</string>
    <string>${xmlEscape(token)}</string>
    <string>--label</string>
    <string>${xmlEscape(labelToken)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Month</key>
    <integer>${fire.getMonth() + 1}</integer>
    <key>Day</key>
    <integer>${fire.getDate()}</integer>
    <key>Hour</key>
    <integer>${fire.getHours()}</integer>
    <key>Minute</key>
    <integer>${fire.getMinutes()}</integer>
  </dict>
${environmentBlock(home)}  <key>StandardOutPath</key>
  <string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

function uid(): number {
  return process.getuid?.() ?? 501;
}

function domain(): string {
  return `gui/${uid()}`;
}

function writeTimerPlist(
  until: Date,
  token: string,
  labelToken: string,
): string {
  const path = plistPathFor(labelToken);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buildPlist(until, token, labelToken));
  return path;
}

/**
 * Writes and loads a timer for this session only. `labelToken` names the job;
 * it defaults to the session token but can differ, which is how an expiry puts
 * a replacement in place without reusing the label it is about to retire.
 */
export async function armTimer(
  until: Date,
  token: string,
  labelToken: string = token,
): Promise<void> {
  const path = writeTimerPlist(until, token, labelToken);
  await exec(LAUNCHCTL, ["bootout", `${domain()}/${labelFor(labelToken)}`], {
    allowFailure: true,
  });
  const boot = await exec(LAUNCHCTL, ["bootstrap", domain(), path], {
    allowFailure: true,
  });
  if (boot.code === 0) return;

  rmSync(path, { force: true });
  throw new CLIError(
    `Could not schedule the auto-off timer (launchctl exited ${boot.code}).`,
    { code: "launchd_failed", hint: "try again, or use awake on --forever" },
  );
}

/** Unloads and deletes one session's timer. Never touches another session's. */
export async function removeTimer(labelToken: string): Promise<void> {
  rmSync(plistPathFor(labelToken), { force: true });
  await exec(LAUNCHCTL, ["bootout", `${domain()}/${labelFor(labelToken)}`], {
    allowFailure: true,
  });
}

/** Retires the pre-token shared label left behind by an older version. */
export async function removeLegacyTimer(): Promise<void> {
  rmSync(legacyPlistPath(), { force: true });
  await exec(LAUNCHCTL, ["bootout", `${domain()}/${BASE_LABEL}`], {
    allowFailure: true,
  });
}

// Waits for a pid to exit, then runs launchctl. Every value it needs arrives as
// a positional argument: the script text itself never carries a label or a
// path, so nothing has to be quoted or escaped into it.
export const DETACHED_SCRIPT = `i=0
while /bin/kill -0 "$1" 2>/dev/null; do
  i=$((i+1))
  if [ "$i" -gt 100 ]; then break; fi
  /bin/sleep 0.1
done
exec /bin/launchctl bootout "$3/$2"
`;

export function detachedArgs(pid: number, label: string): string[] {
  return ["-c", DETACHED_SCRIPT, "awake-detach", String(pid), label, domain()];
}

function spawnDetached(pid: number, label: string): void {
  const child = spawn("/bin/sh", detachedArgs(pid, label), {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

/** Drops one session's plist now and unloads its job once `pid` has exited. */
export function removeTimerDetached(labelToken: string, pid: number): void {
  rmSync(plistPathFor(labelToken), { force: true });
  spawnDetached(pid, labelFor(labelToken));
}

export const RETRY_SCRIPT = `/bin/sleep 60
exec "$1" "$2" off --if-expired --token "$3"`;

/**
 * Last-resort retry when launchd won't take a timer: run the same expiry again
 * in a minute from a detached shell, with the runtime, entrypoint and token as
 * positional arguments.
 */
export function retryDetached(token: string, pid: number): void {
  assertToken(token);
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      RETRY_SCRIPT,
      "awake-retry",
      process.execPath,
      resolve(process.argv[1] ?? ""),
      token,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
}
