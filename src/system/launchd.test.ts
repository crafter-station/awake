import { expect, test } from "bun:test";
import { CLIError } from "../utils/errors.js";
import {
  assertLabel,
  assertToken,
  BASE_LABEL,
  buildPlist,
  DETACHED_SCRIPT,
  detachedArgs,
  labelFor,
  labelBelongsTo,
  plistPathFor,
  RETRY_SCRIPT,
  retryDetached,
} from "./launchd.js";

const TOKEN = "6f1c2f7a-1b2c-4d3e-8f90-1234567890ab";
const OTHER = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const until = new Date("2026-01-01T12:00:30.000Z");

function withStateDir(dir: string | undefined, fn: () => void): void {
  const previous = process.env.AWAKE_STATE_DIR;
  if (dir === undefined) delete process.env.AWAKE_STATE_DIR;
  else process.env.AWAKE_STATE_DIR = dir;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.AWAKE_STATE_DIR;
    else process.env.AWAKE_STATE_DIR = previous;
  }
}

test("every session gets its own label and plist", () => {
  expect(labelFor(TOKEN)).toBe(`${BASE_LABEL}.${TOKEN}`);
  expect(labelFor(TOKEN)).not.toBe(labelFor(OTHER));
  expect(plistPathFor(TOKEN)).toEndWith(`${BASE_LABEL}.${TOKEN}.plist`);
  expect(plistPathFor(TOKEN)).not.toBe(plistPathFor(OTHER));
});

test("rejects a token that isn't a UUID before it reaches a filename", () => {
  for (const bad of [
    "../../etc/passwd",
    "session-abc",
    "6f1c2f7a-1b2c-4d3e-8f90-1234567890a",
    "",
    "6f1c2f7a-1b2c-4d3e-8f90-1234567890abcd",
    "6f1c2f7a-1b2c-4d3e-8f90-1234567890ag",
  ]) {
    expect(() => labelFor(bad)).toThrow(CLIError);
    expect(() => plistPathFor(bad)).toThrow(CLIError);
    expect(() => buildPlist(until, bad)).toThrow(CLIError);
  }
});

test("the plist label and token match the session it belongs to", () => {
  const plist = buildPlist(until, TOKEN);
  const args = plist.slice(plist.indexOf("ProgramArguments"));

  expect(plist).toContain(`<key>Label</key>
  <string>${BASE_LABEL}.${TOKEN}</string>`);
  expect(args).toContain("<string>off</string>");
  expect(args).toContain("<string>--if-expired</string>");
  expect(args).toContain("<string>--token</string>");
  expect(args).toContain(`<string>${TOKEN}</string>`);
});

test("hands the state directory to the job as one resolved absolute path", () => {
  withStateDir("relative/state dir", () => {
    const plist = buildPlist(until, TOKEN);
    const home = `${process.cwd()}/relative/state dir`;

    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain(`<string>${home}</string>`);
    expect(plist).toContain(`<string>${home}/awake.log</string>`);
    expect(plist).not.toContain("<string>relative/state dir</string>");
  });
});

test("leaves the job environment alone for the default state directory", () => {
  withStateDir(undefined, () => {
    expect(buildPlist(until, TOKEN)).not.toContain("EnvironmentVariables");
  });
});

test("the plist can run a session under a different label", () => {
  const plist = buildPlist(until, TOKEN, OTHER);

  expect(plist).toContain(`<key>Label</key>
  <string>${BASE_LABEL}.${OTHER}</string>`);
  expect(plist).toContain("<string>--token</string>");
  expect(plist).toContain("<string>--label</string>");
  // The session it expires is still the token; only the job name moved.
  expect(plist).toContain(`<string>--token</string>
    <string>${TOKEN}</string>
    <string>--label</string>
    <string>${OTHER}</string>`);
  expect(plistPathFor(OTHER)).toEndWith(`${BASE_LABEL}.${OTHER}.plist`);
});

test("the detached helper gets its label positionally, never in the script", () => {
  const label = labelFor(TOKEN);
  const args = detachedArgs(4242, label);

  expect(args[1]).toBe(DETACHED_SCRIPT);
  expect(args[1]).not.toContain(label);
  expect(args.slice(2)).toEqual([
    "awake-detach",
    "4242",
    label,
    expect.stringMatching(/^gui\/\d+$/),
  ]);
  expect(args[4]).toBe(label);
});

test("the fallback retry passes runtime, entrypoint and token positionally", () => {
  expect(RETRY_SCRIPT).toContain('/bin/sleep 60');
  expect(RETRY_SCRIPT).toContain('exec "$1" "$2" off --if-expired --token "$3"');
  expect(() => retryDetached("not-a-uuid", 1)).toThrow(CLIError);
});

test("a retry label is bound to the token it belongs to", () => {
  const retry = `${TOKEN}.${OTHER}`;

  expect(labelFor(retry)).toBe(`${BASE_LABEL}.${TOKEN}.${OTHER}`);
  expect(plistPathFor(retry)).toEndWith(`${BASE_LABEL}.${TOKEN}.${OTHER}.plist`);
  expect(labelBelongsTo(retry, TOKEN)).toBe(true);
  expect(labelBelongsTo(TOKEN, TOKEN)).toBe(true);
  expect(labelBelongsTo(OTHER, TOKEN)).toBe(false);
  expect(labelBelongsTo(`${OTHER}.${TOKEN}`, TOKEN)).toBe(false);
  expect(labelBelongsTo(`${TOKEN}.`, TOKEN)).toBe(false);
  expect(labelBelongsTo(`${TOKEN}.not-a-uuid`, TOKEN)).toBe(false);
});

test("rejects a label that is not a token or a token plus retry id", () => {
  for (const bad of [`${TOKEN}.`, TOKEN.replace("6f", "zz"), "retry", ""]) {
    expect(() => labelFor(bad)).toThrow(CLIError);
  }
  expect(() => buildPlist(until, TOKEN, `${TOKEN}.not-a-uuid`)).toThrow(
    CLIError,
  );
});

test("rejects uppercase UUID variants that would collide on a case-insensitive volume", () => {
  const upper = TOKEN.toUpperCase();

  expect(() => assertToken(upper)).toThrow(CLIError);
  expect(() => assertLabel(upper)).toThrow(CLIError);
  expect(() => labelFor(upper)).toThrow(CLIError);
  expect(() => plistPathFor(upper)).toThrow(CLIError);
  expect(() => buildPlist(until, upper)).toThrow(CLIError);
  expect(() => buildPlist(until, TOKEN, `${upper}.${OTHER}`)).toThrow(CLIError);

  expect(labelBelongsTo(upper, TOKEN)).toBe(false);
  expect(labelBelongsTo(`${upper}.${OTHER}`, TOKEN)).toBe(false);
  expect(labelBelongsTo(upper, upper)).toBe(false);
  expect(labelBelongsTo(TOKEN, TOKEN)).toBe(true);
});
