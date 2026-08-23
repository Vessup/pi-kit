import { expect, test } from "bun:test";
import {
  boundedWebHistory,
  messagesToWebHistory,
  WEB_HISTORY_MAX_BYTES,
  WEB_HISTORY_MAX_ENTRIES,
} from "../web/history.ts";
import {
  CommandRejectedError,
  ManagedRpcSession,
} from "../web/server/managed-rpc-session.ts";

function message(id: string, text: string) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "assistant", content: text, timestamp: 1 },
  };
}

test("web history drops entries before the latest compaction boundary", () => {
  const history = boundedWebHistory([
    message("old", "old transcript"),
    {
      type: "compaction",
      id: "compact",
      parentId: "old",
      timestamp: "2026-01-01T00:01:00.000Z",
      summary: "summary",
    },
    message("new", "new transcript"),
  ]);
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({
    id: "web-compaction-compact",
    message: { role: "assistant" },
  });
  expect(JSON.stringify(history)).toContain("summary");
  expect(JSON.stringify(history)).not.toContain("old transcript");
  expect(JSON.stringify(history)).toContain("new transcript");
});

test("web history keeps the transcript across a clear-boundary compaction", () => {
  const input = [
    message("old", "old transcript"),
    {
      type: "compaction",
      id: "compact",
      summary: "post-clear summary",
      details: { clearContextBoundary: true },
    },
    message("new", "new transcript"),
  ];
  const history = boundedWebHistory(input);
  expect(boundedWebHistory(history)).toEqual(history);

  expect(history.map((item) => (item as { id?: string }).id)).toEqual([
    "old",
    "web-compaction-compact",
    "new",
  ]);
  expect(JSON.stringify(history)).toContain("old transcript");
  expect(JSON.stringify(history)).toContain("post-clear summary");
  expect(JSON.stringify(history)).toContain("new transcript");
});

test("web history reserves the newest summary after a clear boundary", () => {
  const history = boundedWebHistory(
    [
      message("old", "old transcript"),
      {
        type: "compaction",
        id: "clear-compaction",
        summary: "obsolete clear summary",
        details: { clearContextBoundary: true },
      },
      message("middle", "middle transcript"),
      {
        type: "compaction",
        id: "latest-compaction",
        summary: "latest summary",
      },
      message("new", "new transcript"),
    ],
    { maxEntries: 2 },
  );

  expect(history.map((item) => (item as { id?: string }).id)).toEqual([
    "web-compaction-latest-compaction",
    "new",
  ]);
  expect(JSON.stringify(history)).toContain("latest summary");
  expect(JSON.stringify(history)).not.toContain("obsolete clear summary");
});

test("web history remains idempotent after bounding a clear transcript", () => {
  const input = [
    message("old", "old transcript"),
    {
      type: "compaction",
      id: "clear-compaction",
      summary: "clear summary",
      details: { clearContextBoundary: true },
    },
    message("middle", "middle transcript"),
    {
      type: "compaction",
      id: "latest-compaction",
      summary: "latest summary",
    },
    message("new", "new transcript"),
  ];
  const history = boundedWebHistory(input, { maxEntries: 3 });
  expect(history.map((item) => (item as { id?: string }).id)).toEqual([
    "middle",
    "web-compaction-latest-compaction",
    "new",
  ]);
  expect(boundedWebHistory(history, { maxEntries: 3 })).toEqual(history);
});

test("web history keeps transcript messages across a clear-context marker", () => {
  const history = boundedWebHistory([
    message("old", "old transcript"),
    {
      type: "custom",
      id: "clear",
      customType: "vessup:clear-context",
      timestamp: "2026-01-01T00:01:00.000Z",
    },
    message("new", "new transcript"),
  ]);

  expect(history.map((item) => (item as { id?: string }).id)).toEqual([
    "old",
    "new",
  ]);
});

test("managed web history follows the active branch and fetches later entries incrementally", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  const calls: Array<string | undefined> = [];
  session.getEntries = async (since?: string) => {
    calls.push(since);
    if (since === "active") {
      return {
        entries: [
          {
            type: "message",
            id: "next",
            parentId: "active",
            message: { role: "assistant", content: "continued" },
          },
        ],
        leafId: "next",
      };
    }
    return {
      entries: [
        {
          type: "message",
          id: "root",
          parentId: null,
          message: { role: "user", content: "root" },
        },
        {
          type: "message",
          id: "abandoned",
          parentId: "root",
          message: { role: "assistant", content: "abandoned" },
        },
        {
          type: "message",
          id: "active",
          parentId: "root",
          message: { role: "assistant", content: "active" },
        },
      ],
      leafId: "active",
    };
  };

  expect(JSON.stringify(await session.getWebHistory())).not.toContain(
    "abandoned",
  );
  expect(JSON.stringify(await session.getWebHistory())).toContain("continued");
  expect(calls).toEqual([undefined, "active"]);
});

test("managed initial raw history cache stays bounded", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  const entries = Array.from(
    { length: WEB_HISTORY_MAX_ENTRIES + 100 },
    (_, index) => ({
      id: `entry-${index}`,
      type: "message",
      parentId: index > 0 ? `entry-${index - 1}` : null,
      message: { role: "assistant", content: `message ${index}` },
    }),
  );
  session.getEntries = async () => ({
    entries,
    leafId: `entry-${entries.length - 1}`,
  });

  await session.getWebHistory();

  const cache = (session as unknown as { webHistoryEntries: unknown[] })
    .webHistoryEntries;
  expect(cache).toHaveLength(WEB_HISTORY_MAX_ENTRIES);
  expect(cache[0]).toMatchObject({ id: "entry-100" });
});

test("managed history does not rehydrate an intentionally truncated ancestry", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  const entries = Array.from(
    { length: WEB_HISTORY_MAX_ENTRIES + 1 },
    (_, index) => ({
      id: `entry-${index}`,
      type: "message",
      parentId: index > 0 ? `entry-${index - 1}` : null,
      message: { role: "assistant", content: `message ${index}` },
    }),
  );
  const calls: Array<string | undefined> = [];
  session.getEntries = async (since?: string) => {
    calls.push(since);
    return since
      ? { entries: [], leafId: entries.at(-1)?.id ?? null }
      : { entries, leafId: entries.at(-1)?.id ?? null };
  };

  await session.getWebHistory();
  await session.getWebHistory();

  expect(calls).toEqual([undefined, "entry-600"]);
});

test("managed history rehydrates when a new branch crosses an omitted ancestor", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  const entries = Array.from(
    { length: WEB_HISTORY_MAX_ENTRIES + 1 },
    (_, index) => ({
      id: `entry-${index}`,
      type: "message",
      parentId: index > 0 ? `entry-${index - 1}` : null,
      message: { role: "assistant", content: `message ${index}` },
    }),
  );
  const calls: Array<string | undefined> = [];
  session.getEntries = async (since?: string) => {
    calls.push(since);
    if (calls.length === 1) return { entries, leafId: "entry-600" };
    if (since === "entry-600")
      return {
        entries: [
          {
            id: "branch",
            type: "message",
            parentId: "entry-50",
            message: { role: "assistant", content: "branch" },
          },
        ],
        leafId: "branch",
      };
    return {
      entries: [
        ...entries,
        {
          id: "branch",
          type: "message",
          parentId: "entry-50",
          message: { role: "assistant", content: "branch" },
        },
      ],
      leafId: "branch",
    };
  };

  await session.getWebHistory();
  await session.getWebHistory();

  expect(calls).toEqual([undefined, "entry-600", undefined]);
});

test("managed raw history cache drops an oversized entry at the byte bound", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  const entries = [
    {
      id: "small",
      type: "message",
      parentId: null,
      message: { role: "assistant", content: "small" },
    },
    {
      id: "oversized",
      type: "message",
      parentId: "small",
      message: {
        role: "assistant",
        content: "x".repeat(WEB_HISTORY_MAX_BYTES),
      },
    },
    {
      id: "latest",
      type: "message",
      parentId: "oversized",
      message: { role: "assistant", content: "latest" },
    },
  ];
  session.getEntries = async () => ({ entries, leafId: "latest" });

  await session.getWebHistory();

  const cache = (session as unknown as { webHistoryEntries: unknown[] })
    .webHistoryEntries;
  expect(cache.map((entry) => (entry as { id?: string }).id)).toEqual([
    "latest",
  ]);
  expect(cache.map((entry) => (entry as { id?: string }).id)).not.toContain(
    "oversized",
  );
  expect(
    new TextEncoder().encode(JSON.stringify(cache)).byteLength,
  ).toBeLessThanOrEqual(WEB_HISTORY_MAX_BYTES);
});

test("managed clear waits for a newly appended context boundary", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  let entriesCall = 0;
  const sinceCalls: Array<string | undefined> = [];
  session.getCommands = async () => ({
    commands: [
      {
        name: "clear",
        source: "extension",
        sourceInfo: { path: "/repo/extensions/clear-context.ts" },
      },
    ],
  });
  session.getEntries = async (since?: string) => {
    sinceCalls.push(since);
    entriesCall += 1;
    return {
      entries:
        entriesCall === 1
          ? [{ id: "before", type: "message" }]
          : [
              { id: "before", type: "message" },
              {
                id: "clear",
                type: "custom",
                customType: "vessup:clear-context",
              },
            ],
      leafId: "clear",
    };
  };
  session.send = async () => undefined;

  await expect(session.clear()).resolves.toEqual({ cleared: true });
  expect(entriesCall).toBe(2);
  expect(sinceCalls).toEqual([undefined, "before"]);
});

test("managed clear treats post-dispatch history failures as uncertain", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  let entriesCall = 0;
  session.getCommands = async () => ({
    commands: [
      {
        name: "clear",
        source: "extension",
        sourceInfo: { path: "/repo/extensions/clear-context.ts" },
      },
    ],
  });
  session.getEntries = async () => {
    entriesCall += 1;
    if (entriesCall === 1) return { entries: [{ id: "before" }] };
    throw new Error("history transport timed out");
  };
  session.send = async () => undefined;

  await expect(session.clear()).rejects.toMatchObject({
    name: "CommandDeliveryUncertainError",
  });
  expect(entriesCall).toBe(2);
});

test("managed history falls back only for an unsupported entries command", async () => {
  const session = new ManagedRpcSession({
    cwd: "/repo",
    onEvent: () => undefined,
    onExit: () => undefined,
  });
  session.getEntries = async () => {
    throw new CommandRejectedError("Unknown command: get_entries");
  };
  session.getMessages = async () => ({
    messages: [{ role: "user", content: "fallback" }],
  });
  expect(JSON.stringify(await session.getWebHistory())).toContain("fallback");
});

test("managed history propagates other entries failures without falling back", async () => {
  for (const failure of [
    new CommandRejectedError("Unknown command: get_entries_v2"),
    new Error("entries transport failed"),
  ]) {
    const session = new ManagedRpcSession({
      cwd: "/repo",
      onEvent: () => undefined,
      onExit: () => undefined,
    });
    session.getEntries = async () => {
      throw failure;
    };
    let messagesCalled = false;
    session.getMessages = async () => {
      messagesCalled = true;
      return { messages: [{ role: "user", content: "fallback" }] };
    };

    await expect(session.getWebHistory()).rejects.toThrow(failure.message);
    expect(messagesCalled).toBe(false);
  }
});

test("web history reserves space for the compaction summary", () => {
  const history = boundedWebHistory(
    [
      {
        type: "compaction",
        id: "compact",
        timestamp: "2026-01-01T00:01:00.000Z",
        summary: "required summary",
      },
      message("one", "one"),
      message("two", "two"),
    ],
    { maxEntries: 2 },
  );
  expect(history.map((entry) => (entry as { id?: string }).id)).toEqual([
    "web-compaction-compact",
    "two",
  ]);
});

test("web history remains byte bounded and truncates oversized content", () => {
  const history = boundedWebHistory([message("large", "x".repeat(400_000))], {
    maxBytes: 400_000,
  });
  expect(history).toHaveLength(1);
  const serialized = JSON.stringify(history);
  expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(
    400_000,
  );
  expect(serialized).toContain("Pi Web truncated");
});

test("oversized history images become explicit omission markers", () => {
  const history = boundedWebHistory([
    {
      type: "message",
      id: "image",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: "x".repeat(4 * 1024 * 1024 + 1),
          },
        ],
      },
    },
  ]);
  expect(JSON.stringify(history)).toContain(
    "omitted an oversized image/png attachment",
  );
});

test("aggregate image size cannot drop an otherwise valid prompt", () => {
  const history = boundedWebHistory(
    [
      {
        type: "message",
        id: "multi-image",
        message: {
          role: "user",
          content: [
            { type: "text", text: "compare these" },
            { type: "image", mimeType: "image/png", data: "a".repeat(700) },
            { type: "image", mimeType: "image/jpeg", data: "b".repeat(700) },
          ],
        },
      },
    ],
    { maxBytes: 1_000 },
  );
  const serialized = JSON.stringify(history);
  expect(history).toHaveLength(1);
  expect(serialized).toContain("compare these");
  expect(serialized).toContain("omitted an oversized image/png attachment");
  expect(serialized).toContain("omitted an oversized image/jpeg attachment");
});

test("managed context messages become bounded semantic history", () => {
  const history = messagesToWebHistory([
    {
      role: "compactionSummary",
      summary: "prior work",
      tokensBefore: 100,
      timestamp: 1,
    },
    {
      role: "custom",
      customType: "hidden",
      display: false,
      content: "not visible",
      timestamp: 2,
    },
    { role: "branchSummary", summary: "not previously rendered", timestamp: 3 },
    { role: "user", content: "continue", timestamp: 4 },
  ]);
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({ message: { role: "assistant" } });
  expect(history[1]).toMatchObject({
    message: { role: "user", content: "continue" },
  });
});
