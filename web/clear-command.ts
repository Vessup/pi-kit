export const WEB_CLEAR_CONTEXT_ENTRY = "vessup:clear-context";

/**
 * Identify Pi's clear-context extension command rather than an unrelated
 * extension/prompt/skill that happens to use the reserved name.
 */
export function isWebClearContextCommand(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const command = value as {
    name?: unknown;
    source?: unknown;
    sourceInfo?: { path?: unknown };
  };
  return (
    command.name === "clear" &&
    command.source === "extension" &&
    typeof command.sourceInfo?.path === "string" &&
    /(?:^|[\\/])extensions[\\/]clear-context\.ts$/u.test(
      command.sourceInfo.path,
    )
  );
}

/** Match a clear command invocation, including one with rejected arguments. */
export function isWebClearInvocation(text: string): boolean {
  return /^\/clear(?:\s|$)/.test(text);
}

/** Match only the argument-free clear command. */
export function isWebClearCommand(text: string): boolean {
  return /^\/clear\s*$/.test(text);
}
