import { randomUUID } from "node:crypto";
import { CLIError } from "../utils/errors.js";
import {
  armTimer,
  labelBelongsTo,
  removeLegacyTimer,
  removeTimer,
  removeTimerDetached,
  retryDetached,
} from "./launchd.js";
import { withLock, type LockOptions } from "./lock.js";
import { isSleepDisabled, setSleepDisabled } from "./pmset.js";
import { clearState, readState, writeState, type AwakeState } from "./state.js";

// How long to wait before retrying an auto-off that could not restore sleep.
const RETRY_MS = 60_000;
// An expiry waits longer than a foreground command for the lock: giving up on
// it means the timer is gone for a year.
const EXPIRY_LOCK_SECONDS = 60;

export interface SessionDeps {
  selfPid: number;
  now: () => number;
  newToken: () => string;
  readState: () => AwakeState | null;
  writeState: (state: AwakeState) => void;
  clearState: () => void;
  isSleepDisabled: () => Promise<boolean>;
  setSleepDisabled: (disabled: boolean) => Promise<void>;
  armTimer: (
    until: Date,
    token: string,
    labelToken?: string,
  ) => Promise<void>;
  removeTimer: (token: string) => Promise<void>;
  removeTimerDetached: (labelToken: string, pid: number) => void;
  retryDetached: (token: string, pid: number) => void;
  removeLegacyTimer: () => Promise<void>;
  lock?: LockOptions;
}

export interface DisableResult {
  reason:
    | "expired"
    | "manual"
    | "already_off"
    | "not_expired"
    | "stale"
    | "retrying";
  wasEnabled: boolean | null;
  state: AwakeState | null;
}

type Cleanup =
  | { kind: "none" }
  | { kind: "inline"; tokens: string[] }
  | { kind: "detached"; label: string };

export function realDeps(): SessionDeps {
  return {
    selfPid: process.pid,
    now: () => Date.now(),
    newToken: () => randomUUID(),
    readState,
    writeState,
    clearState,
    isSleepDisabled,
    setSleepDisabled,
    armTimer,
    removeTimer,
    removeTimerDetached,
    retryDetached,
    removeLegacyTimer,
  };
}

function past(until: string | null, now: number): Date | null {
  if (!until) return null;
  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return null;
  return date.getTime() <= now ? date : null;
}

/** Best effort: drop whatever timers this session could own. */
export async function retire(
  state: AwakeState | null,
  deps: SessionDeps,
): Promise<void> {
  if (state?.token) {
    try {
      await deps.removeTimer(state.token);
    } catch {}
  }
  try {
    await deps.removeLegacyTimer();
  } catch {}
}

// The previous session's timer was never touched while the new one was being
// armed, so putting its state back is the whole rollback. When there is nothing
// to fall back to, sleep has to come back on: a machine that stays awake with
// no timer is the one state that must never survive a failure.
async function rollback(
  previous: AwakeState | null,
  abandonedToken: string,
  deps: SessionDeps,
): Promise<void> {
  let restored = false;
  try {
    if (previous) deps.writeState(previous);
    else deps.clearState();
    restored = true;
  } catch {}

  try {
    await deps.removeTimer(abandonedToken);
  } catch {}

  if (restored && previous) return;

  try {
    if (await deps.isSleepDisabled()) await deps.setSleepDisabled(false);
  } catch {}
}

export async function enable(
  durationSeconds: number | null,
  deps: SessionDeps,
): Promise<AwakeState> {
  return withLock(async () => {
    // Read the clock under the lock: a duration that ran out while waiting for
    // another command must not arm a timer that can never be needed.
    const now = deps.now();
    const until =
      durationSeconds === null ? null : new Date(now + durationSeconds * 1000);
    if (until && until.getTime() <= now) {
      throw new CLIError("That duration has already elapsed.", {
        code: "invalid_arguments",
        hint: "pass a duration longer than 0s",
      });
    }

    const previous = deps.readState();
    const token = deps.newToken();
    const state: AwakeState = {
      token,
      enabled_at: new Date(now).toISOString(),
      until: until ? until.toISOString() : null,
    };

    // Arm the new timer under its own label while the previous session and its
    // timer stay exactly as they are: a crash in here loses nothing, and the
    // old timer still matches the old state.
    if (until) {
      try {
        await deps.armTimer(until, token);
      } catch (error) {
        try {
          await deps.removeTimer(token);
        } catch {}
        throw error;
      }
    }

    try {
      deps.writeState(state);
    } catch (error) {
      try {
        await deps.removeTimer(token);
      } catch {}
      throw error;
    }

    try {
      await deps.setSleepDisabled(true);
    } catch (error) {
      await rollback(previous, token, deps);
      throw error;
    }

    // Retire the session this one replaced, plus any pre-token shared timer.
    if (previous?.token && previous.token !== token) {
      try {
        await deps.removeTimer(previous.token);
      } catch {}
    }
    try {
      await deps.removeLegacyTimer();
    } catch {}

    return state;
  }, deps.lock);
}

export async function disable(
  opts: { ifExpired?: boolean; token?: string; label?: string },
  deps: SessionDeps,
): Promise<DisableResult> {
  let failure: unknown = null;

  // A label is only usable when it belongs to the token, and that is settled
  // before the lock is taken: a busy recovery must never be able to retire a
  // foreign label. Anything else is ignored, never rejected mid-recovery.
  const requestedLabel =
    opts.label !== undefined &&
    opts.token !== undefined &&
    labelBelongsTo(opts.label, opts.token)
      ? opts.label
      : undefined;

  // The job that fired is named by its label, which is not always the session
  // token: an expiry may have been re-armed under a fresh label.
  const ownLabel = requestedLabel ?? opts.token;

  const cleanupFor = (labelToken: string | undefined): Cleanup => {
    if (opts.ifExpired) {
      return labelToken ? { kind: "detached", label: labelToken } : { kind: "none" };
    }
    return { kind: "inline", tokens: labelToken ? [labelToken] : [] };
  };

  let outcome: { result: DisableResult; cleanup: Cleanup };
  try {
    outcome = await withLock(
      async () => {
        const now = deps.now();
        const state = deps.readState();
        const fired = opts.token ?? state?.token;
        // Manual off retires the current session's job; the session token names
        // it unless an expiry was re-armed under its own label.
        const sessionLabel = requestedLabel ?? opts.token ?? state?.token;

        if (opts.ifExpired) {
          // A timer is only allowed to end the session it was armed for.
          if (opts.token !== undefined && state?.token !== opts.token) {
            // Replaced by a later session: this job only retires a label that
            // belongs to its own token, and never the live session's label, so
            // a stale callback cannot unload a timer it does not own.
            const label = requestedLabel;
            const owned = label !== undefined && label !== state?.token;
            return {
              result: { reason: "stale", wasEnabled: null, state } as DisableResult,
              cleanup: owned
                ? { kind: "detached", label: label as string }
                : { kind: "none" },
            };
          }
          if (!past(state?.until ?? null, now)) {
            return {
              result: {
                reason: "not_expired",
                wasEnabled: null,
                state,
              } as DisableResult,
              cleanup: { kind: "none" } as Cleanup,
            };
          }
        }

        const wasEnabled = await deps.isSleepDisabled();

        if (wasEnabled) {
          try {
            await deps.setSleepDisabled(false);
          } catch (error) {
            failure = error;
            // A manual off arms nothing: the caller asked for sleep to come
            // back, so it gets the error instead of a new timer.
            if (!opts.ifExpired) {
              return {
                result: { reason: "retrying", wasEnabled, state } as DisableResult,
                cleanup: { kind: "none" } as Cleanup,
              };
            }

            const retryToken = deps.newToken();
            const retry = new Date(now + RETRY_MS);
            const retryState: AwakeState = {
              token: retryToken,
              enabled_at: state?.enabled_at ?? new Date(now).toISOString(),
              until: retry.toISOString(),
            };

            // The replacement is its own job under its own label, armed and
            // confirmed before the state mentions it.
            let armed = false;
            try {
              await deps.armTimer(retry, retryToken);
              armed = true;
            } catch {}

            if (armed) {
              deps.writeState(retryState);
              return {
                result: { reason: "retrying", wasEnabled, state } as DisableResult,
                cleanup: cleanupFor(sessionLabel),
              };
            }

            // No replacement timer. If sleep comes back, this session is done.
            let restored = false;
            try {
              await deps.setSleepDisabled(false);
              restored = true;
            } catch {}
            if (restored) {
              deps.clearState();
              return {
                result: { reason: "retrying", wasEnabled, state } as DisableResult,
                cleanup: cleanupFor(sessionLabel),
              };
            }

            // Neither a timer nor normal sleep: keep the state and the job, and
            // leave a detached retry so the expiry still has a way back.
            // Only an expiry has a deadline worth retrying; a manual off
            // reports the failure to whoever asked for it.
            const token = state?.token ?? opts.token;
            if (opts.ifExpired && token) {
              try {
                deps.retryDetached(token, deps.selfPid);
              } catch {}
            }
            return {
              result: { reason: "retrying", wasEnabled, state } as DisableResult,
              cleanup: { kind: "none" } as Cleanup,
            };
          }
        }

        deps.clearState();

        const reason = opts.ifExpired
          ? "expired"
          : wasEnabled
            ? "manual"
            : "already_off";
        return {
          result: { reason, wasEnabled, state } as DisableResult,
          cleanup: cleanupFor(sessionLabel),
        };
      },
      {
        ...deps.lock,
        timeoutSeconds: opts.ifExpired
          ? EXPIRY_LOCK_SECONDS
          : deps.lock?.timeoutSeconds,
      },
    );
  } catch (error) {
    // An expiry that could not get the lock still has to happen. A replacement
    // job goes in under a fresh label first, and only once launchd confirms it
    // is loaded does the job that fired get retired.
    if (
      opts.ifExpired &&
      opts.token &&
      (error as { code?: string }).code === "busy"
    ) {
      // The retry is named `<token>.<retryId>`: bound to this session, and
      // distinct from the label it replaces.
      const label = `${opts.token}.${deps.newToken()}`;
      const until = new Date(deps.now() + RETRY_MS);
      let armed = false;
      try {
        await deps.armTimer(until, opts.token, label);
        armed = true;
      } catch {}

      if (armed) {
        try {
          deps.removeTimerDetached(ownLabel ?? opts.token, deps.selfPid);
        } catch {}
      } else {
        try {
          deps.retryDetached(opts.token, deps.selfPid);
        } catch {}
      }
    }
    throw error;
  }

  // Retire timers only once the lock is released. From inside the job, booting
  // our own label out kills this very process, so the detached helper waits for
  // it to exit; holding the lock through that would strand it.
  if (outcome.cleanup.kind === "detached") {
    try {
      deps.removeTimerDetached(outcome.cleanup.label, deps.selfPid);
    } catch {}
  } else if (outcome.cleanup.kind === "inline") {
    for (const token of outcome.cleanup.tokens) {
      try {
        await deps.removeTimer(token);
      } catch {}
    }
    try {
      await deps.removeLegacyTimer();
    } catch {}
  }

  if (failure !== null) throw failure;
  return outcome.result;
}
