import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Console, Effect, Option, Schedule } from "effect";
import { Command, Flag } from "effect/cli";
import { ensureWebToken, webSecretFile } from "../channels/web/auth.ts";
import { runningGateway } from "../core/home.ts";
import { readSettings } from "../pages/settings.ts";
import { botDir, control, resolveBot, userError } from "./control.ts";

interface RawBotJson {
  channels: { id: string; type: string; secrets?: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
}

export const webCommand = Command.make(
  "web",
  {
    bot: Flag.String("bot").pipe(Flag.optional, Flag.withDescription("Which bot. Default: $POTS_BOT, or the only bot.")),
    channel: Flag.String("channel").pipe(Flag.optional, Flag.withDescription("Which web channel ID. Default: the first web channel.")),
    enable: Flag.Boolean("enable").pipe(Flag.withDefault(false), Flag.withDescription("Add a web channel to bot.json if none is configured.")),
    open: Flag.Boolean("open").pipe(Flag.withDefault(false), Flag.withDescription("Open the local Web Chat URL in your default browser.")),
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const dir = botDir(id);
      const defPath = join(dir, "bot.json");
      const raw = JSON.parse(readFileSync(defPath, "utf8")) as RawBotJson;
      const wantedId = Option.getOrUndefined(input.channel);
      let channel = raw.channels.find((c) => c.type === "web" && (!wantedId || c.id === wantedId));

      if (!channel) {
        if (!input.enable) {
          return yield* Effect.fail(
            userError(`${id} has no web channel; run "pots web --enable" or add {"id": "web", "type": "web"} to "channels" in ${defPath}`),
          );
        }
        const newId = wantedId ?? (raw.channels.some((c) => c.id === "web") ? `web-${raw.channels.length + 1}` : "web");
        channel = { id: newId, type: "web" };
        raw.channels.push(channel);
        writeFileSync(defPath, `${JSON.stringify(raw, null, 2)}\n`);
        yield* Console.error(`Added web channel "${newId}" to ${defPath}.`);
        if (runningGateway() !== undefined) {
          const targetId = newId;
          yield* control(id, "GET", "/status").pipe(
            Effect.flatMap((res) => {
              const status = res as { channels?: { id: string }[] };
              return status.channels?.some((c) => c.id === targetId) ? Effect.succeed(res) : Effect.fail(userError("waiting for channel"));
            }),
            Effect.retry({ times: 20, schedule: Schedule.spaced("500 millis") }),
            Effect.ignore,
          );
        }
      }

      const secretFile = webSecretFile(dir, channel.id, channel.secrets);
      const token = ensureWebToken(secretFile);
      let port: number | undefined;
      if (runningGateway() !== undefined) {
        const pageServer = yield* control(id, "GET", "/page/server").pipe(Effect.option);
        if (Option.isSome(pageServer)) {
          const info = pageServer.value as { port?: number };
          port = info.port;
        }
      }
      port ??= readSettings().pagePort;
      if (port === undefined) {
        return yield* Effect.fail(userError("the gateway is not running and no pagePort is recorded yet; start it with pots start or pots service install"));
      }

      const url = `http://127.0.0.1:${port}/chat/${encodeURIComponent(id)}/${encodeURIComponent(channel.id)}/?token=${encodeURIComponent(token)}`;
      yield* Console.log(url);
      if (input.open) {
        openInBrowser(url);
      }
    }),
).pipe(Command.withDescription("Print (or open) the local-only Web Chat URL for a bot."));

function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? { bin: "open", args: [url] }
      : process.platform === "win32"
        ? { bin: "cmd", args: ["/c", "start", "", url] }
        : { bin: "xdg-open", args: [url] };
  try {
    const child = spawn(cmd.bin, cmd.args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    // URL is already printed to stdout.
  }
}
