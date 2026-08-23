export type AssistantTerminalNotice = {
  kind: "error" | "stopped";
  title: string;
  detail: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function assistantTerminalNotice(
  message: unknown,
): AssistantTerminalNotice | undefined {
  if (!isRecord(message) || message.role !== "assistant") return undefined;
  const stopReason =
    typeof message.stopReason === "string" ? message.stopReason : undefined;
  if (stopReason !== "error" && stopReason !== "aborted") return undefined;
  const rawDetail =
    typeof message.errorMessage === "string" && message.errorMessage.trim()
      ? message.errorMessage.trim()
      : undefined;
  const stopDetail =
    rawDetail
      ?.trim()
      .replace(/[.!?]+$/u, "")
      .toLowerCase() ?? "";

  const hasUserAbortContext = (tail: string): boolean =>
    /\b(before\s+pi\s+could\s+finish|user|stop|button|manual|cancel(?:led)?|by\s+the\s+user)\b/u.test(
      tail,
    );

  const startsWithUserAbortPhrase = (prefix: string): boolean => {
    if (!stopDetail.startsWith(prefix)) return false;
    const tail = stopDetail.slice(prefix.length).trim();
    return tail === "" || hasUserAbortContext(tail);
  };

  const isUserAbortMessage =
    stopReason === "aborted" ||
    startsWithUserAbortPhrase("request was aborted") ||
    startsWithUserAbortPhrase("request aborted") ||
    startsWithUserAbortPhrase("this operation was aborted") ||
    startsWithUserAbortPhrase("this operation aborted") ||
    startsWithUserAbortPhrase("the operation was aborted") ||
    startsWithUserAbortPhrase("the operation aborted");

  const detail =
    rawDetail ??
    (isUserAbortMessage
      ? "The operation was aborted before Pi could finish."
      : "Pi stopped before completing the response.");
  return isUserAbortMessage
    ? { kind: "stopped", title: "Stopped", detail }
    : { kind: "error", title: "Run failed", detail };
}

export function agentEndTerminalNotice(
  event: unknown,
): AssistantTerminalNotice | undefined {
  if (
    !isRecord(event) ||
    event.type !== "agent_end" ||
    !Array.isArray(event.messages)
  )
    return undefined;
  for (let index = event.messages.length - 1; index >= 0; index -= 1) {
    const notice = assistantTerminalNotice(event.messages[index]);
    if (notice) return notice;
  }
  return undefined;
}
