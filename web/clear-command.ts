import type { WebSlashCommand } from "./protocol.js";

export const WEB_CLEAR_COMMAND: WebSlashCommand = {
  name: "clear",
  description: "Clear conversation context while keeping the transcript",
  source: "extension",
  location: "temporary",
};

/** Match only the argument-free clear command. */
export function isWebClearCommand(text: string): boolean {
  return /^\/clear\s*$/.test(text);
}

/** Keep clear visible while connected to stale native command metadata. */
export function includeWebClearCommand(
  commands: WebSlashCommand[],
): WebSlashCommand[] {
  return commands.some((command) => command.name === "clear")
    ? commands
    : [WEB_CLEAR_COMMAND, ...commands];
}
