import {
  type ContextEvent,
  type ExtensionAPI,
  type SessionEntry,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";

export const CLEAR_CONTEXT_ENTRY = "vessup:clear-context";
export const CLEAR_CONTEXT_MATERIALIZED_ENTRY =
  "vessup:clear-context-materialized";
export const CLEAR_CONTEXT_COMPLETE_MESSAGE = "Context cleared.";
const CLEAR_COMPACTION_DETAIL = "clearContextBoundary";

function latestActiveClear(
  entries: readonly SessionEntry[],
): SessionEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom") continue;
    if (entry.customType === CLEAR_CONTEXT_MATERIALIZED_ENTRY) return undefined;
    if (entry.customType === CLEAR_CONTEXT_ENTRY) return entry;
  }
  return undefined;
}

/** Add a durable boundary after which earlier conversation is excluded from LLM context. */
export function clearSessionContext(
  pi: Pick<ExtensionAPI, "appendEntry">,
): void {
  pi.appendEntry(CLEAR_CONTEXT_ENTRY);
}

/** Preserve the transcript while returning only context messages after the latest clear boundary. */
export function contextAfterLatestClear(
  entries: readonly SessionEntry[],
): ContextEvent["messages"] | undefined {
  const clear = latestActiveClear(entries);
  if (!clear) return undefined;
  const clearIndex = entries.indexOf(clear);
  return entries
    .slice(clearIndex + 1)
    .flatMap((entry) => sessionEntryToContextMessages(entry));
}

export default function clearContextExtension(pi: ExtensionAPI): void {
  pi.registerCommand("clear", {
    description: "Clear conversation context while keeping the transcript",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("/clear does not accept arguments", "error");
        return;
      }
      await ctx.waitForIdle();
      clearSessionContext(pi);
      ctx.ui.notify(CLEAR_CONTEXT_COMPLETE_MESSAGE, "info");
    },
  });

  pi.on("context", (_event, ctx) => {
    const messages = contextAfterLatestClear(
      ctx.sessionManager.buildContextEntries(),
    );
    return messages === undefined ? undefined : { messages };
  });

  // Pi prepares compaction from the raw branch rather than the context hook's
  // filtered messages. Materialize an active clear as an empty compaction whose
  // retained tail starts at the boundary, so pre-clear text is never summarized.
  pi.on("session_before_compact", (event) => {
    const clear = latestActiveClear(event.branchEntries);
    if (!clear) return undefined;
    return {
      compaction: {
        summary: "",
        firstKeptEntryId: clear.id,
        tokensBefore: event.preparation.tokensBefore,
        details: { [CLEAR_COMPACTION_DETAIL]: true },
      },
    };
  });

  pi.on("session_compact", (event) => {
    const details = event.compactionEntry.details;
    if (
      !details ||
      typeof details !== "object" ||
      !(CLEAR_COMPACTION_DETAIL in details)
    )
      return;
    pi.appendEntry(CLEAR_CONTEXT_MATERIALIZED_ENTRY);
  });
}
