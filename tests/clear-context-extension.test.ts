import { expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import clearContextExtension, {
  CLEAR_CONTEXT_COMPLETE_MESSAGE,
  CLEAR_CONTEXT_ENTRY,
  CLEAR_CONTEXT_MATERIALIZED_ENTRY,
  contextAfterLatestClear,
} from "../extensions/clear-context.ts";

function entry(value: Record<string, unknown>): SessionEntry {
  return value as unknown as SessionEntry;
}

test("clear context retains only messages after the latest durable boundary", () => {
  const before = {
    role: "user" as const,
    content: "old context",
    timestamp: 1,
  };
  const after = {
    role: "user" as const,
    content: "new context",
    timestamp: 2,
  };
  const entries = [
    entry({ type: "message", message: before }),
    entry({ type: "custom", customType: CLEAR_CONTEXT_ENTRY }),
    entry({ type: "model_change", provider: "test", modelId: "model" }),
    entry({ type: "message", message: after }),
  ];

  expect(contextAfterLatestClear(entries)).toEqual([after]);
  expect(contextAfterLatestClear(entries.slice(0, 1))).toBeUndefined();
  expect(contextAfterLatestClear(entries.slice(0, 2))).toEqual([]);
});

test("a clear boundary is materialized without summarizing cleared context", async () => {
  const handlers = new Map<string, (event: never) => unknown>();
  const appended: string[] = [];
  clearContextExtension({
    appendEntry: (customType: string) => appended.push(customType),
    registerCommand: () => undefined,
    on: (name: string, handler: (event: never) => unknown) => {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);

  const clear = entry({
    type: "custom",
    id: "clear-id",
    customType: CLEAR_CONTEXT_ENTRY,
  });
  const compaction = (await handlers.get("session_before_compact")?.({
    branchEntries: [
      entry({ type: "message", message: { role: "user" } }),
      clear,
    ],
    preparation: {
      tokensBefore: 123,
      settings: { keepRecentTokens: 20_000, reserveTokens: 16_384 },
    },
  } as never)) as {
    compaction?: {
      summary?: string;
      firstKeptEntryId?: string;
      tokensBefore?: number;
    };
  };
  expect(compaction.compaction).toMatchObject({
    summary: "",
    firstKeptEntryId: "clear-id",
    tokensBefore: 123,
  });

  handlers.get("session_compact")?.({
    compactionEntry: { details: { clearContextBoundary: true } },
  } as never);
  expect(appended).toEqual([CLEAR_CONTEXT_MATERIALIZED_ENTRY]);
  expect(
    contextAfterLatestClear([
      clear,
      entry({
        type: "custom",
        customType: CLEAR_CONTEXT_MATERIALIZED_ENTRY,
      }),
    ]),
  ).toBeUndefined();
});

test("the clear command appends a boundary and reports completion", async () => {
  let handler:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | undefined;
  const appended: string[] = [];
  const notifications: Array<{ message: string; level?: string }> = [];

  clearContextExtension({
    appendEntry: (customType: string) => appended.push(customType),
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
    on: () => undefined,
  } as unknown as ExtensionAPI);
  if (!handler) throw new Error("clear command was not registered");

  await handler("", {
    waitForIdle: async () => undefined,
    ui: {
      notify: (message: string, level?: string) =>
        notifications.push({ message, level }),
    },
  } as unknown as ExtensionCommandContext);

  expect(appended).toEqual([CLEAR_CONTEXT_ENTRY]);
  expect(notifications).toEqual([
    { message: CLEAR_CONTEXT_COMPLETE_MESSAGE, level: "info" },
  ]);
});

test("the clear command rejects arguments without changing context", async () => {
  let handler:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | undefined;
  let appended = false;
  let notification = "";

  clearContextExtension({
    appendEntry: () => {
      appended = true;
    },
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
    on: () => undefined,
  } as unknown as ExtensionAPI);
  if (!handler) throw new Error("clear command was not registered");

  await handler("unexpected", {
    waitForIdle: async () => undefined,
    ui: {
      notify: (message: string) => {
        notification = message;
      },
    },
  } as unknown as ExtensionCommandContext);

  expect(appended).toBe(false);
  expect(notification).toBe("/clear does not accept arguments");
});
