import chalk from "chalk";
import { Command, Option } from "commander";
import { notify } from "../system/notify.js";
import { getBattery } from "../system/pmset.js";
import { disable, realDeps } from "../system/session.js";
import { buildStatusPayload } from "../system/statusPayload.js";
import { isSudoersConfigured } from "../system/sudoers.js";
import {
  type GlobalFlags,
  resolveFormat,
} from "../output/formatter.js";
import { printJson } from "../output/json.js";
import { handleError } from "../utils/errors.js";
import { requireMacOS } from "../utils/platform.js";

export function createOffCommand(): Command {
  const cmd = new Command("off")
    .description("Restore normal sleep (closing the lid sleeps the Mac)")
    .option("--if-expired", "Only turn off when the auto-off time has passed")
    .addOption(
      new Option(
        "--token <id>",
        "internal: the session this timer was armed for",
      ).hideHelp(),
    )
    .addOption(
      new Option(
        "--label <id>",
        "internal: the job label this timer runs under",
      ).hideHelp(),
    )
    .addHelpText(
      "after",
      `
Examples:
  awake off            # back to normal sleep behavior
  awake off --json     # agent-friendly output

--if-expired is used internally by the auto-off timer.`,
    )
    .action(async (opts: { ifExpired?: boolean; token?: string; label?: string }) => {
      const globals = cmd.parent?.opts() as GlobalFlags;
      const format = resolveFormat(globals);

      try {
        requireMacOS();
        const ifExpired = Boolean(opts.ifExpired);
        const { reason, wasEnabled } = await disable(
          { ifExpired, token: opts.token, label: opts.label },
          realDeps(),
        );

        if (reason === "stale" || reason === "not_expired") {
          // Either a timer that fired before its deadline (RunAtLoad) or one
          // armed for a session `awake on` has since replaced. Leave whatever
          // is running now alone.
          if (format === "json") {
            printJson({ enabled: null, reason });
          } else {
            console.log("\n  auto-off time has not passed - nothing to do\n");
          }
          return;
        }

        if (ifExpired && wasEnabled) {
          await notify(
            "Awake",
            "Auto-off: your Mac can sleep normally again.",
          );
        }

        if (format === "json") {
          // Skip the extra battery lookup for the unattended --if-expired
          // path (launchd invokes this with no one reading it beyond the
          // log file) - only build the full snapshot for manual/menu calls.
          if (ifExpired) {
            printJson({ enabled: false, was_enabled: wasEnabled, reason });
          } else {
            const payload = buildStatusPayload(
              false,
              null,
              await getBattery(),
              isSudoersConfigured(),
            );
            printJson({ ...payload, was_enabled: wasEnabled, reason });
          }
        } else {
          console.log("");
          if (wasEnabled) {
            console.log(
              `  ${chalk.blue("○")} awake is ${chalk.bold("off")} - normal sleep behavior restored`,
            );
          } else {
            console.log(
              `  ${chalk.blue("○")} awake was already off - nothing to do`,
            );
          }
          console.log("");
        }
      } catch (error) {
        handleError(error, format);
      }
    });

  return cmd;
}
