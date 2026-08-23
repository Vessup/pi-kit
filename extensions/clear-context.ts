import {
  type ContextEvent,
  type ExtensionAPI,
  estimateTokens,
  findCutPoint,
  generateSummaryWithUsage,
  type SessionEntry,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { WEB_CLEAR_CONTEXT_ENTRY } from "../web/clear-command.js";

export const CLEAR_CONTEXT_ENTRY = WEB_CLEAR_CONTEXT_ENTRY;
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

function preparePostClearCompaction(
  entries: SessionEntry[],
  settings: { keepRecentTokens: number; reserveTokens: number },
):
  | {
      firstKeptEntryId: string;
      messagesToSummarize: ContextEvent["messages"];
      turnPrefixMessages: ContextEvent["messages"];
      tokensBefore: number;
      settings: typeof settings;
    }
  | undefined {
  const cutPoint = findCutPoint(
    entries,
    0,
    entries.length,
    settings.keepRecentTokens,
  );
  const firstKeptEntry = entries[cutPoint.firstKeptEntryIndex];
  if (!firstKeptEntry?.id) return undefined;
  const historyEnd = cutPoint.isSplitTurn
    ? cutPoint.turnStartIndex
    : cutPoint.firstKeptEntryIndex;
  const messagesToSummarize = entries
    .slice(0, historyEnd)
    .flatMap((entry) => sessionEntryToContextMessages(entry));
  const turnPrefixMessages = cutPoint.isSplitTurn
    ? entries
        .slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
        .flatMap((entry) => sessionEntryToContextMessages(entry))
    : [];
  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0)
    return undefined;
  return {
    firstKeptEntryId: firstKeptEntry.id,
    messagesToSummarize,
    turnPrefixMessages,
    tokensBefore: entries
      .flatMap((entry) => sessionEntryToContextMessages(entry))
      .reduce((total, message) => total + estimateTokens(message), 0),
    settings,
  };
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
  // filtered messages. Rebuild preparation from the post-clear branch so neither
  // automatic nor explicit compaction can summarize pre-clear text.
  pi.on("session_before_compact", async (event, ctx) => {
    const clear = latestActiveClear(event.branchEntries);
    if (!clear) return undefined;

    const clearIndex = event.branchEntries.indexOf(clear);
    const postClearEntries = event.branchEntries
      .slice(clearIndex)
      .map((entry, index) =>
        index === 0 ? { ...entry, parentId: null } : entry,
      );
    const preparation = preparePostClearCompaction(
      postClearEntries,
      event.preparation.settings,
    );
    if (!preparation) {
      return {
        compaction: {
          summary: "",
          firstKeptEntryId: clear.id,
          tokensBefore: event.preparation.tokensBefore,
          details: { [CLEAR_COMPACTION_DETAIL]: true },
        },
      };
    }

    const model = ctx.model;
    if (!model) return { cancel: true };
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) throw new Error(auth.error);
    const response = await generateSummaryWithUsage(
      [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
      model,
      preparation.settings.reserveTokens,
      auth.apiKey,
      auth.headers
        ? Object.fromEntries(
            Object.entries(auth.headers).flatMap(([key, value]) =>
              typeof value === "string" ? [[key, value]] : [],
            ),
          )
        : undefined,
      event.signal,
      event.customInstructions,
      undefined,
      ctx.thinkingLevel,
    );
    return {
      compaction: {
        summary: response.text,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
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
