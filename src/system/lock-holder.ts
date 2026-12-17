import { writeFileSync } from "node:fs";
import { currentLock, withLock } from "./lock.js";

// Used by lock.test.ts to drive the real lockf holder from another process.
const marker = process.env.AWAKE_HOLD_MARKER;
const holdMs = Number(process.env.AWAKE_HOLD_MS ?? "30000");
const sleepCommand = process.env.AWAKE_SLEEP_COMMAND
  ? (JSON.parse(process.env.AWAKE_SLEEP_COMMAND) as string[])
  : undefined;

await withLock(
  async () => {
    if (marker) writeFileSync(marker, "held\n");
    if (sleepCommand) {
      await currentLock()?.sleep(true);
      if (marker) writeFileSync(`${marker}.slept`, "slept\n");
    }
    await new Promise((resolve) => setTimeout(resolve, holdMs));
  },
  { sleepCommand },
);
