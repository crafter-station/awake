import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIError, SetupRequiredError } from "../utils/errors.js";
import { lockPath, type RunLocked } from "./lock.js";
import { BASE_LABEL } from "./launchd.js";
import { disable, enable, realDeps, type SessionDeps } from "./session.js";
import { writeState, type AwakeState } from "./state.js";

const root = mkdtempSync(join(tmpdir(), "awake-session-"));
process.env.AWAKE_STATE_DIR = root;

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const SELF = 4242;
const TOKEN = "6f1c2f7a-1b2c-4d3e-8f90-1234567890ab";
const RETRY = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const OTHER = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Harness extends SessionDeps {
  calls: string[];
  sleepDisabled: boolean;
  state: AwakeState | null;
  lockHeld: boolean[];
}

function at(offsetSeconds: number): string {
  return new Date(NOW + offsetSeconds * 1000).toISOString();
}

function memoryLock(): RunLocked {
  let tail: Promise<unknown> = Promise.resolve();
  return (<T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => run());
    tail = next.catch(() => {});
    return next;
  }) as RunLocked;
}

function harness(
  opts: {
    state?: AwakeState | null;
    sleepDisabled?: boolean;
    armTimer?: (until: Date, token: string) => Promise<void>;
    setSleepDisabled?: (disabled: boolean) => Promise<void>;
    lock?: RunLocked;
  } = {},
): Harness {
  let counter = 0;
  const h: Harness = {
    selfPid: SELF,
    calls: [],
    sleepDisabled: opts.sleepDisabled ?? false,
    state: opts.state ?? null,
    lockHeld: [],
    now: () => NOW,
    newToken: () => `token-${++counter}`,
    readState: () => h.state,
    writeState: (state) => {
      h.calls.push(`write:${state.token}:${state.until ?? "forever"}`);
      h.state = state;
    },
    clearState: () => {
      h.calls.push("clear");
      h.state = null;
    },
    isSleepDisabled: async () => h.sleepDisabled,
    setSleepDisabled: async (disabled) => {
      h.calls.push(`sleep:${disabled}`);
      if (opts.setSleepDisabled) {
        await opts.setSleepDisabled(disabled);
        return;
      }
      h.sleepDisabled = disabled;
    },
    armTimer: async (until, token, labelToken) => {
      const label = labelToken ? `:label=${labelToken}` : "";
      h.calls.push(`arm:${token}:${until.toISOString()}${label}`);
      if (opts.armTimer) await opts.armTimer(until, token);
    },
    removeTimer: async (token) => {
      h.calls.push(`remove:${token}`);
    },
    removeTimerDetached: (token, pid) => {
      h.lockHeld.push(existsSync(lockPath()));
      h.calls.push(`remove-detached:${token}:${pid}`);
    },
    retryDetached: (token, pid) => {
      h.calls.push(`retry-detached:${token}:${pid}`);
    },
    removeLegacyTimer: async () => {
      h.calls.push("remove-legacy");
    },
    lock: { lock: opts.lock ?? memoryLock() },
  };
  return h;
}

function settle(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("enable", () => {
  test("arms the new timer before touching state, then retires the old one", async () => {
    const previous: AwakeState = {
      token: "old",
      enabled_at: at(-3600),
      until: at(1800),
    };
    const h = harness({ state: previous, sleepDisabled: true });

    const state = await enable(600, h);

    expect(state.token).toBe("token-1");
    expect(h.calls).toEqual([
      `arm:token-1:${at(600)}`,
      `write:token-1:${at(600)}`,
      "sleep:true",
      "remove:old",
      "remove-legacy",
    ]);
    const armed = h.calls.indexOf(`arm:token-1:${at(600)}`);
    const written = h.calls.indexOf(`write:token-1:${at(600)}`);
    expect(armed).toBeLessThan(written);
  });

  test("rejects a duration that already elapsed, without touching anything", async () => {
    const h = harness({ sleepDisabled: true });
    await expect(enable(0, h)).rejects.toThrow(CLIError);
    expect(h.calls).toEqual([]);
    expect(h.state).toBeNull();
  });

  test("a timer that cannot be armed leaves the previous session untouched", async () => {
    const previous: AwakeState = {
      token: "old",
      enabled_at: at(-3600),
      until: at(1800),
    };
    const h = harness({
      state: previous,
      sleepDisabled: true,
      armTimer: async () => {
        throw new CLIError("launchctl exited 5", { code: "launchd_failed" });
      },
    });

    await expect(enable(600, h)).rejects.toThrow("launchctl exited 5");

    expect(h.state).toEqual(previous);
    expect(h.calls).toEqual([`arm:token-1:${at(600)}`, "remove:token-1"]);
    expect(h.sleepDisabled).toBe(true);
  });

  test("rolls back to the previous session when sleep cannot be switched on", async () => {
    const previous: AwakeState = {
      token: "old",
      enabled_at: at(-3600),
      until: at(1800),
    };
    const h = harness({
      state: previous,
      sleepDisabled: true,
      setSleepDisabled: async () => {
        throw new SetupRequiredError();
      },
    });

    await expect(enable(600, h)).rejects.toThrow(SetupRequiredError);

    expect(h.state).toEqual(previous);
    expect(h.calls).toContain("write:old:" + previous.until);
    expect(h.calls).toContain("remove:token-1");
    expect(h.calls).not.toContain("clear");
    expect(h.calls).not.toContain("sleep:false");
    expect(h.calls).not.toContain("remove:old");
  });

  test("restores sleep when there is no session to roll back to", async () => {
    const h = harness({
      sleepDisabled: true,
      setSleepDisabled: async (disabled) => {
        if (disabled) throw new SetupRequiredError();
      },
    });

    await expect(enable(600, h)).rejects.toThrow(SetupRequiredError);

    expect(h.calls).toContain("clear");
    expect(h.calls).toContain("sleep:false");
    expect(h.state).toBeNull();
  });

  test("never palms a legacy session off with an empty token", async () => {
    const previous: AwakeState = { enabled_at: at(-600), until: at(1200) };
    const h = harness({
      state: previous,
      sleepDisabled: true,
      setSleepDisabled: async () => {
        throw new SetupRequiredError();
      },
    });

    await expect(enable(600, h)).rejects.toThrow(SetupRequiredError);

    expect(h.calls.some((call) => call.startsWith("arm:"))).toBe(true);
    expect(h.calls.some((call) => call.startsWith("arm::"))).toBe(false);
    expect(h.state).toEqual(previous);
  });

  test("serializes concurrent enables so the last one wins", async () => {
    const h = harness();
    const [first, second] = await Promise.all([enable(600, h), enable(3600, h)]);

    expect(first.token).toBe("token-1");
    expect(second.token).toBe("token-2");
    expect(h.state?.token).toBe("token-2");
    expect(h.calls).toEqual([
      `arm:token-1:${at(600)}`,
      `write:token-1:${at(600)}`,
      "sleep:true",
      "remove-legacy",
      `arm:token-2:${at(3600)}`,
      `write:token-2:${at(3600)}`,
      "sleep:true",
      "remove:token-1",
      "remove-legacy",
    ]);
  });
});

describe("disable", () => {
  test("an expiry that lands while `on` holds the lock leaves the new session alone", async () => {
    const expired: AwakeState = {
      token: "old",
      enabled_at: at(-3600),
      until: at(-60),
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      state: expired,
      sleepDisabled: true,
      armTimer: async () => {
        await gate;
      },
    });

    const enabling = enable(3600, h);
    await settle();
    const expiry = disable({ ifExpired: true, token: "old" }, h);
    await settle();
    release();

    const [state, result] = await Promise.all([enabling, expiry]);

    expect(result.reason).toBe("stale");
    expect(state.token).toBe("token-1");
    expect(h.state?.token).toBe("token-1");
    expect(h.sleepDisabled).toBe(true);
    expect(h.calls).not.toContain("sleep:false");
    expect(h.calls).not.toContain("clear");
    expect(
      h.calls.some((call) => call.startsWith("remove-detached:")),
    ).toBe(false);
  });

  test("a stale expiry callback never touches the current session's timer", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-600),
      until: at(-60),
    };
    const h = harness({ state: current, sleepDisabled: true });

    const result = await disable({ ifExpired: true, token: "old" }, h);

    expect(result.reason).toBe("stale");
    expect(h.state).toEqual(current);
    expect(h.sleepDisabled).toBe(true);
    // Only `<base>.old` may ever be retired, and a stale callback retires nothing.
    expect(h.calls).toEqual([]);
  });

  test("a stale callback retires a label bound to its own token", async () => {
    const current: AwakeState = {
      token: OTHER,
      enabled_at: at(-600),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    const result = await disable(
      { ifExpired: true, token: TOKEN, label: `${TOKEN}.${RETRY}` },
      h,
    );

    expect(result.reason).toBe("stale");
    expect(h.calls).toEqual([`remove-detached:${TOKEN}.${RETRY}:${SELF}`]);
    expect(h.state).toEqual(current);
  });

  test("a stale callback retires its own base label", async () => {
    const current: AwakeState = {
      token: OTHER,
      enabled_at: at(-600),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    await disable({ ifExpired: true, token: TOKEN, label: TOKEN }, h);

    expect(h.calls).toEqual([`remove-detached:${TOKEN}:${SELF}`]);
  });

  test("a stale callback never retires a label outside its token", async () => {
    const current: AwakeState = {
      token: OTHER,
      enabled_at: at(-600),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    await disable({ ifExpired: true, token: TOKEN, label: OTHER }, h);
    await disable({ ifExpired: true, token: TOKEN, label: `${OTHER}.${RETRY}` }, h);
    await disable({ ifExpired: true, token: TOKEN, label: "not-a-label" }, h);

    expect(h.calls).toEqual([]);
    expect(h.state).toEqual(current);
  });

  test("a stale callback never retires the live session's label", async () => {
    const current: AwakeState = {
      token: OTHER,
      enabled_at: at(-600),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    await disable({ ifExpired: true, token: TOKEN, label: OTHER }, h);

    expect(h.calls).toEqual([]);
    expect(h.state).toEqual(current);
  });

  test("does nothing when the timer fires before its deadline", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-60),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    const result = await disable({ ifExpired: true, token: "new" }, h);

    expect(result.reason).toBe("not_expired");
    expect(h.calls).toEqual([]);
    expect(h.sleepDisabled).toBe(true);
  });

  test("expiry restores sleep and retires only its own label, after the lock", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    const h = harness({ state: current, sleepDisabled: true });

    const result = await disable({ ifExpired: true, token: "new" }, h);

    expect(result.reason).toBe("expired");
    expect(result.wasEnabled).toBe(true);
    expect(h.calls).toEqual(["sleep:false", "clear", `remove-detached:new:${SELF}`]);
    expect(h.lockHeld).toEqual([false]);
    expect(h.sleepDisabled).toBe(false);
    expect(h.state).toBeNull();
  });

  test("manual off retires the current session and any legacy timer", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-60),
      until: at(600),
    };
    const h = harness({ state: current, sleepDisabled: true });

    const result = await disable({}, h);

    expect(result.reason).toBe("manual");
    expect(h.calls).toEqual([
      "sleep:false",
      "clear",
      "remove:new",
      "remove-legacy",
    ]);
  });

  test("manual off is still idempotent", async () => {
    const h = harness();

    const result = await disable({}, h);

    expect(result.reason).toBe("already_off");
    expect(h.calls).toEqual(["clear", "remove-legacy"]);
  });

  test("an expiry that cannot restore sleep arms a fresh retry timer first", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      setSleepDisabled: async () => {
        throw new SetupRequiredError();
      },
    });

    await expect(disable({ ifExpired: true, token: "new" }, h)).rejects.toThrow(
      SetupRequiredError,
    );

    const retry = at(60);
    const armed = h.calls.indexOf(`arm:token-1:${retry}`);
    const written = h.calls.indexOf(`write:token-1:${retry}`);
    const retired = h.calls.indexOf(`remove-detached:new:${SELF}`);

    expect(h.state?.token).toBe("token-1");
    // The replacement timer exists before the state points at it.
    expect(armed).toBeGreaterThanOrEqual(0);
    expect(written).toBeGreaterThan(armed);
    expect(retired).toBeGreaterThan(written);
    expect(h.state?.until).toBe(retry);
    expect(h.state?.enabled_at).toBe(current.enabled_at);
    expect(armed).toBeGreaterThanOrEqual(0);
    expect(retired).toBeGreaterThan(armed);
    // The retry is its own session, so retiring the fired label can't remove it.
    expect(h.calls).not.toContain("remove:token-1");
    expect(h.lockHeld).toEqual([false]);
    expect(h.calls).not.toContain("clear");
    expect(h.sleepDisabled).toBe(true);
  });

  test("clears the session when no retry can be armed but sleep comes back", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    let attempts = 0;
    const h = harness({
      state: current,
      sleepDisabled: true,
      armTimer: async () => {
        throw new CLIError("launchctl exited 5", { code: "launchd_failed" });
      },
      setSleepDisabled: async () => {
        attempts += 1;
        if (attempts === 1) throw new SetupRequiredError();
      },
    });

    await expect(disable({ ifExpired: true, token: "new" }, h)).rejects.toThrow(
      SetupRequiredError,
    );

    expect(attempts).toBe(2);
    expect(h.calls).toContain("clear");
    expect(h.calls).toContain(`remove-detached:new:${SELF}`);
    expect(h.state).toBeNull();
  });

  test("keeps the session and its job when neither a retry nor normal sleep works", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      armTimer: async () => {
        throw new CLIError("launchctl exited 5", { code: "launchd_failed" });
      },
      setSleepDisabled: async () => {
        throw new SetupRequiredError();
      },
    });

    await expect(disable({ ifExpired: true, token: "new" }, h)).rejects.toThrow(
      SetupRequiredError,
    );

    // Nothing was retired or cleared: the recovery path has to survive.
    expect(h.state).toEqual(current);
    expect(h.calls).not.toContain("clear");
    expect(h.calls.some((call) => call.startsWith("remove-detached:"))).toBe(
      false,
    );
    expect(h.calls.some((call) => call.startsWith("write:"))).toBe(false);
    // With no timer and no sleep restoration, a detached retry is the way back.
    expect(h.calls).toContain(`retry-detached:new:${SELF}`);
  });

  test("a manual off that cannot arm a retry surfaces the error instead", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: null,
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      armTimer: async () => {
        throw new CLIError("launchctl exited 5", { code: "launchd_failed" });
      },
      setSleepDisabled: async () => {
        throw new SetupRequiredError();
      },
    });

    await expect(disable({}, h)).rejects.toThrow(SetupRequiredError);

    // A forever session has no deadline to retry, so the user sees the failure
    // and nothing gets armed on the way out.
    expect(h.calls.some((call) => call.startsWith("retry-detached:"))).toBe(
      false,
    );
    expect(h.calls.some((call) => call.startsWith("arm:"))).toBe(false);
    expect(h.state).toEqual(current);
  });

  test("busy recovery arms a replacement label before retiring the fired job", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      lock: (() =>
        Promise.reject(
          new CLIError("Another awake command is still running.", {
            code: "busy",
          }),
        )) as RunLocked,
    });

    await expect(disable({ ifExpired: true, token: "new" }, h)).rejects.toThrow(
      CLIError,
    );

    const retry = at(60);
    expect(h.calls).toEqual([
      `arm:new:${retry}:label=new.token-1`,
      `remove-detached:new:${SELF}`,
    ]);
    // The session token is reused so the retry still matches the state, and the
    // label it runs under is bound to that token.
    expect(h.calls[0]).toContain("label=new.token-1");
    expect(h.state).toEqual(current);
  });

  test("busy recovery ignores a label that does not belong to the token", async () => {
    const current: AwakeState = {
      token: OTHER,
      enabled_at: at(-600),
      until: at(600),
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      lock: (() =>
        Promise.reject(
          new CLIError("Another awake command is still running.", {
            code: "busy",
          }),
        )) as RunLocked,
    });

    await expect(
      disable({ ifExpired: true, token: TOKEN, label: OTHER }, h),
    ).rejects.toThrow(CLIError);
    await expect(
      disable({ ifExpired: true, token: TOKEN, label: `${OTHER}.${RETRY}` }, h),
    ).rejects.toThrow(CLIError);

    const retired = h.calls.filter((call) =>
      call.startsWith("remove-detached:"),
    );
    // Only the token's own base label is ever retired, never the foreign one.
    expect(retired).toEqual([
      `remove-detached:${TOKEN}:${SELF}`,
      `remove-detached:${TOKEN}:${SELF}`,
    ]);
    expect(
      h.calls.some(
        (call) => call.includes(OTHER) && call.startsWith("remove-detached:"),
      ),
    ).toBe(false);
    expect(h.state).toEqual(current);
  });

  test("busy recovery keeps the fired job when the replacement cannot be loaded", async () => {
    const current: AwakeState = {
      token: "new",
      enabled_at: at(-3600),
      until: at(-60),
    };
    const h = harness({
      state: current,
      sleepDisabled: true,
      armTimer: async () => {
        throw new CLIError("launchctl exited 5", { code: "launchd_failed" });
      },
      lock: (() =>
        Promise.reject(
          new CLIError("Another awake command is still running.", {
            code: "busy",
          }),
        )) as RunLocked,
    });

    await expect(disable({ ifExpired: true, token: "new" }, h)).rejects.toThrow(
      CLIError,
    );

    expect(h.calls.some((call) => call.startsWith("remove-detached:"))).toBe(
      false,
    );
    expect(h.calls).toContain(`retry-detached:new:${SELF}`);
    expect(h.state).toEqual(current);
  });
});

test("an uppercase variant of a live token never retires its plist", async () => {
  const home = mkdtempSync(join(tmpdir(), "awake-home-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;

  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const live = join(agents, `${BASE_LABEL}.${TOKEN}.plist`);
  writeFileSync(live, "live\n");

  try {
    // Deadline far ahead: if the token check ever regressed, this test would
    // land on "not_expired" instead of touching pmset.
    writeState({
      token: TOKEN,
      enabled_at: new Date().toISOString(),
      until: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const result = await disable(
      { ifExpired: true, token: TOKEN.toUpperCase(), label: TOKEN.toUpperCase() },
      realDeps(),
    );

    expect(result.reason).toBe("stale");
    // Case-insensitive APFS would resolve the uppercase name to the live plist.
    expect(existsSync(live)).toBe(true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(join(root, "state.json"), { force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
