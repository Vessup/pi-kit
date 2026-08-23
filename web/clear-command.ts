export const WEB_CLEAR_CONTEXT_ENTRY = "vessup:clear-context";

/** Match only the argument-free clear command. */
export function isWebClearCommand(text: string): boolean {
  return /^\/clear\s*$/.test(text);
}
