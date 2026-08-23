export const WEB_CLEAR_CONTEXT_ENTRY = "vessup:clear-context";

/** Match a clear command invocation, including one with rejected arguments. */
export function isWebClearInvocation(text: string): boolean {
  return /^\/clear(?:\s|$)/.test(text);
}

/** Match only the argument-free clear command. */
export function isWebClearCommand(text: string): boolean {
  return /^\/clear\s*$/.test(text);
}
