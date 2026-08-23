import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import autoRouterExtension, {
  AUTO_ROUTER_COMPACTION_EVENT,
  type AutoRouterDependencies,
  escapeTableCell,
  isFirstMeaningfulSessionTurn,
  linearIssueIds,
  referencesLinearIssue,
} from "../extensions/auto-router.ts";
import { classifyTurnComplexity } from "../extensions/auto-router-classify.ts";
import type { AutoRouterSettings } from "../extensions/auto-router-settings.ts";

async function autoRouter(
  pi: ExtensionAPI,
  dependencies: Partial<AutoRouterDependencies> = {},
): Promise<void> {
  await autoRouterExtension(pi, {
    classifyFirstTurn:
      dependencies.classifyFirstTurn ??
      (async ({ ctx, model, prompt, images, reasoningEffort }) =>
        await classifyTurnComplexity(
          ctx.modelRegistry,
          model,
          prompt,
          Boolean(images?.length),
          reasoningEffort,
        )),
  });
}

test("Linear issue detection requires an explicit Linear signal", () => {
  expect(referencesLinearIssue("implement ENG-123")).toBe(false);
  expect(linearIssueIds("implement ENG-123")).toEqual([]);
  expect(
    referencesLinearIssue(
      "https://linear.app/vessup/issue/eng-123/implement-routing",
    ),
  ).toBe(true);
  expect(referencesLinearIssue("list my Linear issues")).toBe(true);
  expect(linearIssueIds("list my Linear issues")).toEqual([]);
  expect(
    linearIssueIds(
      "Linear issues: eng-123 and ENG-124 without regressing HTTP-404 handling",
    ),
  ).toEqual(["ENG-123", "ENG-124"]);
  expect(
    linearIssueIds("/skill:linear-cli OPS-7 while preserving UTF-8 input"),
  ).toEqual(["OPS-7"]);
  expect(
    linearIssueIds("Implement Linear tickets: ENG-123 and ENG-124"),
  ).toEqual(["ENG-123", "ENG-124"]);
  for (const prompt of [
    "upgrade CLAUDE-SONNET-4-5",
    "handle HTTP-404",
    "audit CVE-2024",
    "decode UTF-8 input",
  ]) {
    expect(linearIssueIds(prompt)).toEqual([]);
    expect(referencesLinearIssue(prompt)).toBe(false);
  }
});

test("first-turn detection ignores router metadata but not conversation context", () => {
  expect(isFirstMeaningfulSessionTurn([])).toBe(true);
  expect(
    isFirstMeaningfulSessionTurn([
      {
        type: "custom",
        customType: "vessup:auto-router:active",
        data: { enabled: true },
      },
      { type: "model_change", provider: "auto", modelId: "auto" },
    ]),
  ).toBe(true);
  for (const type of [
    "message",
    "custom_message",
    "compaction",
    "branch_summary",
  ]) {
    expect(isFirstMeaningfulSessionTurn([{ type }])).toBe(false);
  }
});

test("escapeTableCell neutralizes both pipes and line breaks, so one bad reply can't break the rest of the table", () => {
  expect(escapeTableCell("a | b")).toBe("a \\| b");
  expect(escapeTableCell("line one\nline two")).toBe("line one line two");
  expect(escapeTableCell("windows\r\nstyle")).toBe("windows style");
  expect(escapeTableCell("multi\n\n\nblank\nlines")).toBe("multi blank lines");
});

const ENV_VAR = "PI_CODING_AGENT_DIR";
let agentDir: string | undefined;
const usedDirs: string[] = [];

// Each AutoRouterHealthStore instance pins its target path at construction rather than
// re-resolving PI_CODING_AGENT_DIR on every debounced flush, so a save scheduled by one test
// stays pointed at that test's own temp dir no matter what this (process-wide) env var is set to
// by the time the write actually fires - including by an unrelated later test or file. No
// teardown coordination needed as a result; the temp dirs themselves are still kept around until
// the whole run finishes and cleaned up together, purely so a slightly-delayed write always has
// somewhere valid to land.
beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "pi-kit-auto-router-agent-"));
  usedDirs.push(agentDir);
  process.env[ENV_VAR] = agentDir;
});

afterAll(async () => {
  delete process.env[ENV_VAR];
  await Promise.all(usedDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeConfig(settings: AutoRouterSettings): Promise<void> {
  if (!agentDir) throw new Error("agentDir not set");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ autoRouter: settings }),
  );
}

// reasoning: true plus explicit xhigh/max support so fixture models are "fully capable" by
// default - these tests are about routing/escalation/pinning logic, not about effort-support
// clamping specifically (that has its own dedicated tests below), and getSupportedThinkingLevels
// otherwise excludes xhigh/max for any model without an explicit thinkingLevelMap entry for them.
function model(provider: string, id: string): Model<Api> {
  return {
    provider,
    id,
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  } as unknown as Model<Api>;
}

const AUTO_PLACEHOLDER = model("auto", "auto");

type FakeHandler = (event: unknown, ctx: unknown) => unknown;
type ModelRef = { value: Model<Api> | undefined };

type FakePi = {
  pi: ExtensionAPI;
  fire: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
  runCommand: (name: string, args: string, ctx: unknown) => Promise<void>;
  emitEvent: (event: string, value: unknown) => void;
  setModelCalls: Model<Api>[];
  thinkingLevelCalls: string[];
  appendedEntries: Array<{ type: string; data: unknown }>;
  sentMessages: Array<{
    message: unknown;
    options: unknown;
  }>;
  footerEvents: unknown[];
  currentModel: ModelRef;
};

function createFakePi(
  options: {
    setModelResult?:
      | boolean
      | ((model: Model<Api>, call: number) => boolean | Promise<boolean>);
  } = {},
): FakePi {
  const handlers = new Map<string, FakeHandler>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const setModelCalls: Model<Api>[] = [];
  const thinkingLevelCalls: string[] = [];
  const appendedEntries: Array<{ type: string; data: unknown }> = [];
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const footerEvents: unknown[] = [];
  const eventHandlers = new Map<string, (value: unknown) => void>();
  const currentModel: ModelRef = { value: undefined };
  const emitEvent = (event: string, value: unknown) => {
    const handler = eventHandlers.get(event);
    if (handler) handler(value);
    else footerEvents.push(value);
  };

  const pi = {
    registerProvider: () => undefined,
    on: (event: string, handler: FakeHandler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, options);
    },
    appendEntry: (type: string, data: unknown) => {
      appendedEntries.push({ type, data });
    },
    sendMessage: (message: unknown, options: unknown) => {
      sentMessages.push({ message, options });
    },
    events: {
      emit: emitEvent,
      on: (event: string, handler: (value: unknown) => void) => {
        eventHandlers.set(event, handler);
        return () => eventHandlers.delete(event);
      },
    },
    setModel: async (m: Model<Api>) => {
      setModelCalls.push(m);
      const success =
        typeof options.setModelResult === "function"
          ? await options.setModelResult(m, setModelCalls.length)
          : options.setModelResult !== false;
      if (success) currentModel.value = m;
      return success;
    },
    setThinkingLevel: async (level: string) => {
      thinkingLevelCalls.push(level);
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    fire: async (event, payload, ctx) => {
      const handler = handlers.get(event);
      if (!handler) throw new Error(`no handler registered for ${event}`);
      return handler(payload, ctx);
    },
    runCommand: async (name, args, ctx) => {
      const command = commands.get(name);
      if (!command) throw new Error(`no command registered: ${name}`);
      await command.handler(args, ctx as ExtensionCommandContext);
    },
    emitEvent,
    setModelCalls,
    thinkingLevelCalls,
    appendedEntries,
    sentMessages,
    footerEvents,
    currentModel,
  };
}

const FAKE_THEME = { fg: (_kind: string, text: string) => text } as unknown as Theme;

function lastFooterBadge(footerEvents: unknown[]): string | undefined {
  for (let index = footerEvents.length - 1; index >= 0; index -= 1) {
    const event = footerEvents[index] as
      | { modelPrefix?: (theme: Theme) => string | undefined }
      | undefined;
    const badge = event?.modelPrefix?.(FAKE_THEME);
    if (badge) return badge;
  }
  return undefined;
}

type FakeRegistryOptions = {
  models: Model<Api>[];
  unavailable?: Model<Api>[];
  classify?: (prompt: string) => string;
};

function fakeModelRegistry({ models, unavailable = [], classify }: FakeRegistryOptions) {
  // Real Pi always has our registered "auto" placeholder findable, same as any other provider.
  const allModels = [...models, AUTO_PLACEHOLDER];
  const unavailableKeys = new Set(unavailable.map((m) => `${m.provider}/${m.id}`));
  return {
    find: (provider: string, id: string) =>
      // Real Pi also has every registered "auto-<tier>" pinned placeholder findable, the same
      // way it has the bare "auto" one - synthesize rather than requiring every test to list them.
      provider === "auto" && id.startsWith("auto-")
        ? model(provider, id)
        : allModels.find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: (m: Model<Api>) => !unavailableKeys.has(`${m.provider}/${m.id}`),
    getApiKeyForProvider: async () => undefined,
    complete: async (_model: Model<Api>, context: { messages: Array<{ content: Array<{ text?: string }> }> }) => {
      const prompt = context.messages[0]?.content?.[0]?.text ?? "";
      const level = classify ? classify(prompt) : "medium";
      return { content: [{ type: "text", text: level }], usage: undefined };
    },
  };
}

function fakeCtx(options: {
  modelRegistry: ReturnType<typeof fakeModelRegistry>;
  currentModel?: ModelRef;
  model?: Model<Api>;
  thinkingLevel?: string;
  entries?: unknown[];
  sessionId?: string;
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const modelRef = options.currentModel ?? { value: options.model };
  return {
    hasUI: true,
    mode: "rpc",
    isIdle: () => true,
    hasPendingMessages: () => false,
    get model() {
      return modelRef.value;
    },
    thinkingLevel: options.thinkingLevel,
    modelRegistry: options.modelRegistry,
    sessionManager: {
      getSessionId: () => options.sessionId ?? "session-1",
      getEntries: () =>
        options.entries ?? [
          { type: "message", message: { role: "assistant" } },
        ],
      getBranch: () =>
        options.entries ?? [
          { type: "message", message: { role: "assistant" } },
        ],
    },
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setStatus: () => undefined,
      custom: async () => undefined,
    },
    notifications,
  } as unknown as ExtensionContext & { notifications: typeof notifications };
}

function selectAuto(fake: FakePi, ctx: unknown): Promise<unknown> {
  return fake.fire("model_select", { model: { provider: "auto", id: "auto" }, previousModel: undefined, source: "set" }, ctx);
}

function pinnedPlaceholder(tier: string): Model<Api> {
  return model("auto", `auto-${tier}`);
}

function selectPinned(fake: FakePi, ctx: unknown, tier: string): Promise<unknown> {
  return fake.fire(
    "model_select",
    { model: { provider: "auto", id: `auto-${tier}` }, previousModel: undefined, source: "set" },
    ctx,
  );
}

test("selecting Auto marks it active without eagerly routing, showing the adaptive footer badge", async () => {
  const a = model("prov", "model-a");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [a] }), currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  expect(fake.setModelCalls).toEqual([]);
  expect(fake.thinkingLevelCalls).toEqual([]);
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");
});

test("Auto routes manual compaction away from its inert placeholder and restores it afterward", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  const runAction = async (action: "route" | "restore") => {
    const operations: Promise<void>[] = [];
    fake.emitEvent(AUTO_ROUTER_COMPACTION_EVENT, {
      action,
      ctx,
      waitUntil: (operation: Promise<void>) => operations.push(operation),
    });
    await Promise.all(operations);
  };

  await runAction("route");
  expect(fake.currentModel.value?.provider).toBe("prov");
  expect(fake.currentModel.value?.id).toBe("model-a");
  await runAction("restore");
  expect(fake.currentModel.value?.provider).toBe("auto");
  expect(fake.currentModel.value?.id).toBe("auto");
});

test("keeps Auto on a concrete model while a web compaction aborts the agent", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  const runAction = async (
    action: "route" | "restore",
    holdThroughCompaction = false,
  ) => {
    const operations: Promise<void>[] = [];
    fake.emitEvent(AUTO_ROUTER_COMPACTION_EVENT, {
      action,
      ctx,
      holdThroughCompaction,
      waitUntil: (operation: Promise<void>) => operations.push(operation),
    });
    await Promise.all(operations);
  };

  await runAction("route", true);
  await fake.fire("agent_settled", {}, ctx);
  expect(fake.currentModel.value).toBe(a);
  await runAction("restore");
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
});

test("releases a held compaction lease when compaction completes", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  const operations: Promise<void>[] = [];
  fake.emitEvent(AUTO_ROUTER_COMPACTION_EVENT, {
    action: "route",
    ctx,
    holdThroughCompaction: true,
    waitUntil: (operation: Promise<void>) => operations.push(operation),
  });
  await Promise.all(operations);
  await fake.fire("session_compact", {}, ctx);

  fake.currentModel.value = AUTO_PLACEHOLDER;
  await fake.fire("agent_end", {}, ctx);
  expect(fake.currentModel.value).toBe(a);
  await fake.fire("agent_settled", {}, ctx);
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
});

test("discards an unused post-turn compaction route", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  await fake.fire("agent_end", {}, ctx);
  expect(fake.currentModel.value).toBe(a);
  await fake.fire("agent_settled", {}, ctx);

  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
  expect(fake.appendedEntries.at(-1)).toEqual({
    type: "vessup:auto-router:active",
    data: {
      enabled: true,
      pinnedTier: undefined,
      resetRoute: true,
      restoreRoute: undefined,
    },
  });
});

test("discarding a speculative route preserves the prior real Auto route", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
    entries: [
      {
        type: "custom",
        customType: "vessup:auto-router:active",
        data: { enabled: true },
      },
      { type: "model_change", provider: "prov", modelId: "previous" },
      { type: "model_change", provider: "auto", modelId: "auto" },
    ],
  });
  await selectAuto(fake, ctx);

  await fake.fire("agent_end", {}, ctx);
  await fake.fire("agent_settled", {}, ctx);

  expect(fake.appendedEntries.at(-1)).toEqual({
    type: "vessup:auto-router:active",
    data: {
      enabled: true,
      pinnedTier: undefined,
      resetRoute: true,
      restoreRoute: "prov/previous",
    },
  });
});

test("retains a post-turn route when an automatic continuation starts", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  await fake.fire("agent_end", {}, ctx);
  await fake.fire("agent_start", {}, ctx);
  await fake.fire("agent_settled", {}, ctx);

  expect(
    fake.appendedEntries.some(
      ({ data }) =>
        typeof data === "object" &&
        data !== null &&
        (data as { resetRoute?: boolean }).resetRoute === true,
    ),
  ).toBe(false);
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
});

test("retains a post-turn route when compaction actually starts", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  await fake.fire("agent_end", {}, ctx);
  await fake.fire("session_before_compact", {}, ctx);
  await fake.fire("agent_settled", {}, ctx);

  expect(
    fake.appendedEntries.some(
      ({ data }) =>
        typeof data === "object" &&
        data !== null &&
        (data as { resetRoute?: boolean }).resetRoute === true,
    ),
  ).toBe(false);
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
});

test("Auto routes before prompt preflight so compaction cannot use its placeholder", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  await fake.fire("input", { text: "next prompt", source: "interactive" }, ctx);
  await fake.fire("before_agent_start", { prompt: "next prompt" }, ctx);

  expect(fake.currentModel.value).toBe(a);
  expect(fake.setModelCalls).toEqual([a]);
});

test("stops the prompt when its classified model cannot be selected", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  const fake = createFakePi({
    setModelResult: (selected) => selected !== high,
  });
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({
      models: [medium, high],
      classify: () => "high",
    }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  const result = await fake.fire(
    "input",
    { text: "next prompt", source: "interactive" },
    ctx,
  );

  expect(result).toEqual({ action: "handled" });
  expect(fake.setModelCalls).toEqual([high]);
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
  expect(ctx.notifications.some(({ type }) => type === "error")).toBe(true);
});

test("serializes compaction routing with placeholder restoration", async () => {
  const a = model("prov", "model-a");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a] }),
    currentModel: fake.currentModel,
  });
  await selectAuto(fake, ctx);

  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const enteredGate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const originalSetModel = (fake.pi as unknown as {
    setModel: (model: Model<Api>) => Promise<boolean>;
  }).setModel;
  let calls = 0;
  (fake.pi as unknown as {
    setModel: (model: Model<Api>) => Promise<boolean>;
  }).setModel = async (model) => {
    calls++;
    if (calls === 1) {
      entered();
      await gate;
    }
    return originalSetModel(model);
  };

  const runAction = async (action: "route" | "restore") => {
    const operations: Promise<void>[] = [];
    fake.emitEvent(AUTO_ROUTER_COMPACTION_EVENT, {
      action,
      ctx,
      waitUntil: (operation: Promise<void>) => operations.push(operation),
    });
    await Promise.all(operations);
  };

  const routing = runAction("route");
  await enteredGate;
  fake.currentModel.value = a;
  const restoring = runAction("restore");
  await Bun.sleep(5);
  expect(calls).toBe(1);
  release();
  await Promise.all([routing, restoring]);
  expect(calls).toBe(2);
  expect(fake.currentModel.value?.provider).toBe("auto");
});

test("selecting a pinned Auto (<tier>) entry shows that tier in the footer immediately, before any turn runs", async () => {
  const a = model("prov", "model-a");
  await writeConfig({ efforts: { high: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [a] }), currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectPinned(fake, ctx, "high");

  expect(fake.setModelCalls).toEqual([]);
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (high)");
});

test("a pinned Auto (<tier>) entry routes directly within that tier, skipping classification entirely", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  let classifyCalls = 0;
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({
    models: [medium, high],
    // If classification ran, it would say "medium" - proving the pinned tier (high) wins
    // regardless, and that this classifier was never actually asked.
    classify: () => {
      classifyCalls++;
      return "medium";
    },
  });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectPinned(fake, ctx, "high");
  await fake.fire("before_agent_start", { prompt: "anything, complexity doesn't matter here" }, ctx);

  expect(fake.setModelCalls).toEqual([high]);
  expect(fake.thinkingLevelCalls).toEqual(["high"]);
  expect(classifyCalls).toBe(0);
});

test("after a turn settles, /model reverts to the same pinned entry that was selected, not the adaptive one", async () => {
  const high = model("prov", "high-model");
  await writeConfig({ efforts: { high: { models: [{ provider: "prov", id: "high-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [high] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectPinned(fake, ctx, "high");
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  await fake.fire("agent_settled", {}, ctx);

  expect(ctx.model).toEqual(pinnedPlaceholder("high"));
});

test("session_start restores a pinned tier from a persisted entry and reverts to that specific placeholder", async () => {
  const already = model("prov", "already-selected");
  await writeConfig({ efforts: { xhigh: { models: [{ provider: "prov", id: "already-selected" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [already] });
  fake.currentModel.value = already;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    thinkingLevel: "xhigh",
    entries: [
      {
        type: "custom",
        customType: "vessup:auto-router:active",
        data: { enabled: true, pinnedTier: "xhigh" },
      },
    ],
  });

  await fake.fire("session_start", {}, ctx);

  expect(fake.setModelCalls).toEqual([pinnedPlaceholder("xhigh")]);
  expect(ctx.model).toEqual(pinnedPlaceholder("xhigh"));
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (xhigh)");
});

test("before_agent_start self-heals into the correct pinned tier when ctx.model is already that pinned placeholder", async () => {
  const max = model("prov", "max-model");
  await writeConfig({ efforts: { max: { models: [{ provider: "prov", id: "max-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [max] });
  // Simulates defaultModel/defaultProvider being set to a pinned "auto-max" entry globally -
  // no model_select, no session entries, exactly like the earlier defaultModel=auto bug.
  fake.currentModel.value = pinnedPlaceholder("max");
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel, entries: [] });

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([max]);
  expect(fake.thinkingLevelCalls).toEqual(["max"]);
});

test("the first turn defers routing until expanded skills reach the full classifier agent", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  const fullPrompts: string[] = [];
  const requiredIssueContext: boolean[] = [];
  const allowedIssueIds: string[][] = [];
  let fastCalls = 0;
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async ({
      prompt,
      requiresIssueContext,
      allowedIssueIds: allowed,
    }) => {
      fullPrompts.push(prompt);
      requiredIssueContext.push(requiresIssueContext === true);
      allowedIssueIds.push(allowed ?? []);
      return { level: "high", reply: "high", failed: false };
    },
  });
  const registry = fakeModelRegistry({
    models: [medium, high],
    classify: () => {
      fastCalls += 1;
      return "medium";
    },
  });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire(
    "input",
    { text: "/skill:linear-cli ENG-123", source: "interactive" },
    ctx,
  );

  expect(fake.setModelCalls).toEqual([]);
  expect(fullPrompts).toEqual([]);
  await fake.fire(
    "before_agent_start",
    {
      prompt:
        "Loaded Linear skill instructions. Read ENG-123 and implement its acceptance criteria.",
    },
    ctx,
  );

  expect(fullPrompts).toEqual([
    "Loaded Linear skill instructions. Read ENG-123 and implement its acceptance criteria.",
  ]);
  expect(fastCalls).toBe(0);
  expect(requiredIssueContext).toEqual([true]);
  expect(allowedIssueIds).toEqual([["ENG-123"]]);
  expect(fake.setModelCalls).toEqual([high]);
});

test("a first-turn Linear request without an issue ID does not require issue lookup", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
    },
  });

  const requests: Array<{
    requiresIssueContext: boolean;
    allowedIssueIds: string[];
  }> = [];
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async ({ requiresIssueContext, allowedIssueIds }) => {
      requests.push({
        requiresIssueContext: requiresIssueContext === true,
        allowedIssueIds: allowedIssueIds ?? [],
      });
      return { level: "medium", reply: "medium", failed: false };
    },
  });
  const registry = fakeModelRegistry({ models: [medium] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire(
    "input",
    {
      text: "/skill:linear-cli draft a new issue",
      source: "interactive",
    },
    ctx,
  );
  await fake.fire(
    "before_agent_start",
    { prompt: "Loaded Linear skill instructions. Draft a new issue." },
    ctx,
  );

  expect(requests).toEqual([
    { requiresIssueContext: false, allowedIssueIds: [] },
  ]);
  expect(fake.setModelCalls).toEqual([medium]);
});

test("an explicit model selection wins while first-turn classification is running", async () => {
  const medium = model("prov", "medium-model");
  const manual = model("prov", "manual-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
    },
  });

  let releaseClassification!: () => void;
  const classificationBlocked = new Promise<void>((resolve) => {
    releaseClassification = resolve;
  });
  let classificationStarted = false;
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async () => {
      classificationStarted = true;
      await classificationBlocked;
      return { level: "medium", reply: "medium", failed: false };
    },
  });
  const registry = fakeModelRegistry({ models: [medium, manual] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire("input", { text: "do the work", source: "interactive" }, ctx);
  const routing = fake.fire(
    "before_agent_start",
    { prompt: "do the work" },
    ctx,
  );
  while (!classificationStarted) await Bun.sleep(0);

  fake.currentModel.value = manual;
  await fake.fire(
    "model_select",
    {
      model: manual,
      previousModel: AUTO_PLACEHOLDER,
      source: "set",
    },
    ctx,
  );
  releaseClassification();
  await routing;

  expect(fake.currentModel.value).toBe(manual);
  expect(fake.setModelCalls).toEqual([]);
});

test("a pinned Auto selection wins while adaptive first-turn classification is running", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  let releaseClassification!: () => void;
  const classificationBlocked = new Promise<void>((resolve) => {
    releaseClassification = resolve;
  });
  let classificationStarted = false;
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async () => {
      classificationStarted = true;
      await classificationBlocked;
      return { level: "medium", reply: "medium", failed: false };
    },
  });
  const registry = fakeModelRegistry({ models: [medium, high] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire("input", { text: "do the work", source: "interactive" }, ctx);
  const routing = fake.fire(
    "before_agent_start",
    { prompt: "do the work" },
    ctx,
  );
  while (!classificationStarted) await Bun.sleep(0);

  const highPlaceholder = pinnedPlaceholder("high");
  fake.currentModel.value = highPlaceholder;
  await fake.fire(
    "model_select",
    {
      model: highPlaceholder,
      previousModel: AUTO_PLACEHOLDER,
      source: "set",
    },
    ctx,
  );
  releaseClassification();
  await routing;

  expect(fake.setModelCalls).toEqual([high]);
  expect(fake.currentModel.value).toBe(high);
  expect(fake.thinkingLevelCalls).toEqual(["high"]);
});

test("switching sessions invalidates an in-flight first-turn classification", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
    },
  });

  let releaseClassification!: () => void;
  const classificationBlocked = new Promise<void>((resolve) => {
    releaseClassification = resolve;
  });
  let classificationStarted = false;
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async () => {
      classificationStarted = true;
      await classificationBlocked;
      return { level: "medium", reply: "medium", failed: false };
    },
  });
  const registry = fakeModelRegistry({ models: [medium] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const firstCtx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
    sessionId: "session-1",
  });

  await fake.fire("session_start", {}, firstCtx);
  await fake.fire(
    "input",
    { text: "first session work", source: "interactive" },
    firstCtx,
  );
  const routing = fake.fire(
    "before_agent_start",
    { prompt: "first session work" },
    firstCtx,
  );
  while (!classificationStarted) await Bun.sleep(0);

  const secondCtx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
    sessionId: "session-2",
  });
  await fake.fire("session_start", {}, secondCtx);
  releaseClassification();

  await expect(routing).rejects.toThrow("Auto could not route this prompt");
  expect(fake.setModelCalls).toEqual([]);
});

test("switching sessions while a routed model is applying restores the new session model", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
    },
  });

  let releaseModelSelection!: (success: boolean) => void;
  const modelSelectionBlocked = new Promise<boolean>((resolve) => {
    releaseModelSelection = resolve;
  });
  const fake = createFakePi({
    setModelResult: (selected) =>
      selected === medium ? modelSelectionBlocked : true,
  });
  await autoRouter(fake.pi, {
    classifyFirstTurn: async () => ({
      level: "medium",
      reply: "medium",
      failed: false,
    }),
  });
  const registry = fakeModelRegistry({ models: [medium] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const firstCtx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
    sessionId: "session-1",
  });

  await fake.fire("session_start", {}, firstCtx);
  await fake.fire(
    "input",
    { text: "first session work", source: "interactive" },
    firstCtx,
  );
  const routing = fake.fire(
    "before_agent_start",
    { prompt: "first session work" },
    firstCtx,
  );
  while (!fake.setModelCalls.includes(medium)) await Bun.sleep(0);

  const secondCtx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [],
    sessionId: "session-2",
  });
  await fake.fire("session_start", {}, secondCtx);
  releaseModelSelection(true);

  await expect(routing).rejects.toThrow("Auto could not route this prompt");
  expect(fake.setModelCalls).toEqual([medium, AUTO_PLACEHOLDER]);
  expect(fake.currentModel.value).toBe(AUTO_PLACEHOLDER);
});

test("subsequent turns keep the isolated fast evaluator during input preflight", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  let fullCalls = 0;
  let fastCalls = 0;
  const fake = createFakePi();
  await autoRouter(fake.pi, {
    classifyFirstTurn: async () => {
      fullCalls += 1;
      return { level: "medium", reply: "medium", failed: false };
    },
  });
  const registry = fakeModelRegistry({
    models: [medium, high],
    classify: () => {
      fastCalls += 1;
      return "high";
    },
  });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire("input", { text: "continue the refactor" }, ctx);

  expect(fastCalls).toBe(1);
  expect(fullCalls).toBe(0);
  expect(fake.setModelCalls).toEqual([high]);
  await fake.fire(
    "before_agent_start",
    { prompt: "continue the refactor" },
    ctx,
  );
  expect(fastCalls).toBe(1);
  expect(fullCalls).toBe(0);
});

test("before_agent_start routes to the classified tier, and the picker shows Auto again once the turn settles", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({
    models: [medium, high],
    classify: (prompt) => (prompt.includes("refactor") ? "high" : "medium"),
  });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  await fake.fire("before_agent_start", { prompt: "please refactor this multi-file module" }, ctx);
  expect(fake.setModelCalls).toEqual([high]);
  expect(fake.thinkingLevelCalls).toEqual(["high"]);
  // The footer badge reflects the adaptive selection itself, not which tier this particular
  // turn classified to - that's what /usage is for.
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");
  // Mid-turn, /model would show the real routed model, not "Auto".
  expect(ctx.model).toEqual(high);

  await fake.fire("agent_settled", {}, ctx);

  // Once the turn settles, /model shows Auto selected again...
  expect(ctx.model).toEqual(AUTO_PLACEHOLDER);
  expect(fake.setModelCalls.at(-1)).toEqual(AUTO_PLACEHOLDER);
  // ...and the footer badge is unchanged, since the selection never changed.
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");
});

test("before_agent_start notifies when the classifier gives no usable answer, instead of silently defaulting", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({
    efforts: { medium: { models: [{ provider: "prov", id: "medium-model" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  // An empty classifier reply parses to no level word at all - exactly what happened for real
  // when a codex-family model was sent an invalid reasoningEffort value and came back with no
  // text content.
  const registry = fakeModelRegistry({ models: [medium], classify: () => "" });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  // Still routes (defaulting to medium) rather than blocking the turn...
  expect(fake.setModelCalls).toEqual([medium]);
  // ...but the failure is visible, not silent.
  const warning = ctx.notifications.find(
    (n) => n.type === "warning" && n.message.includes("classifier"),
  );
  expect(warning?.message).toContain("(empty reply)");
});

test("a model's `effort` override sets its own thinking level, independent of the tier that routed to it", async () => {
  const high = model("opencode-go", "kimi-k3");
  await writeConfig({
    efforts: {
      high: {
        models: [{ provider: "opencode-go", id: "kimi-k3", effort: "max" }],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [high], classify: () => "high" });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([high]);
  // Routed via the "high" tier (that's what got classified and what /usage groups it under),
  // but dispatched at "max" thinking level per the model's own override.
  expect(fake.thinkingLevelCalls).toEqual(["max"]);
  // The footer badge still just says "Auto (auto)" - the adaptive selection, not the tier or
  // effort this turn happened to land on (that mismatch, e.g. "Auto (max)" next to a model
  // actually running at a lower effort, is exactly what this badge no longer claims).
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");

  await fake.runCommand("usage", "", ctx);
  const notified = ctx.notifications.at(-1)?.message ?? "";
  expect(notified).toContain("high"); // still grouped under its configured tier
  expect(notified).toContain("at max effort"); // classification log shows the real applied effort
});

test("routing to a model whose effort override it doesn't actually support clamps to what it does, and warns instead of silently substituting", async () => {
  // Mirrors the real gpt-5.3-codex-spark case: reasoning-capable, and its own thinkingLevelMap
  // confirms "xhigh" support but has no entry for "max" at all - so per pi-ai's own
  // getSupportedThinkingLevels, this model does not actually support "max" despite it type-checking
  // as a valid AutoRouterEffortLevel.
  const spark = {
    provider: "openai-codex",
    id: "gpt-5.3-codex-spark",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", minimal: "low" },
  } as unknown as Model<Api>;
  await writeConfig({
    efforts: {
      medium: {
        models: [{ provider: "openai-codex", id: "gpt-5.3-codex-spark", effort: "max" }],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [spark], classify: () => "medium" });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  // Still routes and dispatches - never blocks the turn over this...
  expect(fake.setModelCalls).toEqual([spark]);
  // ...but clamps to what the model actually supports rather than sending "max" and getting an
  // empty/broken response back (verified: this is exactly what was happening for real).
  expect(fake.thinkingLevelCalls).toEqual(["xhigh"]);
  // ...and the mismatch is surfaced twice, not silently papered over: once as a whole-config
  // summary at session start (independent of whether anything routes there yet)...
  const startupWarning = ctx.notifications.find(
    (n) => n.type === "warning" && n.message.includes("configured model effort"),
  );
  expect(startupWarning?.message).toContain("gpt-5.3-codex-spark");
  expect(startupWarning?.message).toContain('configured for "max"');
  // ...and again, specifically, at the point this particular turn actually dispatched there.
  const dispatchWarning = ctx.notifications.find(
    (n) => n.type === "warning" && n.message.includes('doesn\'t support "max"'),
  );
  expect(dispatchWarning?.message).toContain("gpt-5.3-codex-spark");
  expect(dispatchWarning?.message).toContain("xhigh");
});

test("session_start warns once per model+effort pair, even when it's configured in multiple tiers", async () => {
  const spark = {
    provider: "openai-codex",
    id: "gpt-5.3-codex-spark",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", minimal: "low" },
  } as unknown as Model<Api>;
  // Same model, same "max" override, configured in both low and medium - exactly the real
  // gpt-5.3-codex-spark case.
  await writeConfig({
    efforts: {
      low: { models: [{ provider: "openai-codex", id: "gpt-5.3-codex-spark", effort: "max" }] },
      medium: { models: [{ provider: "openai-codex", id: "gpt-5.3-codex-spark", effort: "max" }] },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [spark] }), currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);

  const startupWarnings = ctx.notifications.filter((n) => n.message.includes("configured model effort"));
  expect(startupWarnings).toHaveLength(1);
  expect(startupWarnings[0]?.message).toContain("1 configured model effort isn't");
});

test("session_start does not warn when every configured effort override is genuinely supported", async () => {
  const luna = {
    provider: "openai-codex",
    id: "gpt-5.6-luna",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max", minimal: "low" },
  } as unknown as Model<Api>;
  await writeConfig({
    efforts: { medium: { models: [{ provider: "openai-codex", id: "gpt-5.6-luna", effort: "max" }] } },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [luna] }), currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);

  expect(ctx.notifications.some((n) => n.message.includes("configured model effort"))).toBe(false);
});

test("a routed turn's classification is logged and shows up in /usage, so a routing decision can be checked against what the classifier actually said", async () => {
  const medium = model("prov", "medium-model");
  const high = model("prov", "high-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({
    models: [medium, high],
    classify: (prompt) => (prompt.includes("refactor") ? "high" : "medium"),
  });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "please refactor this multi-file module" }, ctx);

  await fake.runCommand("usage", "", ctx);
  const notified = ctx.notifications.at(-1)?.message ?? "";
  expect(notified).toContain("Recent classifications");
  expect(notified).toContain("fast said");
  expect(notified).toContain("high");
  expect(notified).toContain("prov/high-model");
});

test("routing escalates to a higher tier when the classified tier is entirely unhealthy", async () => {
  const c = model("prov", "high-model");
  const d = model("prov", "xhigh-model");
  const medium = model("prov", "medium-model");
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "medium-model" }] },
      high: { models: [{ provider: "prov", id: "high-model" }] },
      xhigh: { models: [{ provider: "prov", id: "xhigh-model" }] },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [medium, c, d], classify: () => "high" });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  // First turn classifies "high" and routes to the high-tier model, making it current.
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([c]);

  // That model then takes a hard auth failure.
  await fake.fire("after_provider_response", { status: 401, headers: {} }, ctx);
  fake.setModelCalls.length = 0;
  fake.thinkingLevelCalls.length = 0;

  // Same classification again should now escalate past the unhealthy high tier.
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([d]);
  expect(fake.thinkingLevelCalls).toEqual(["xhigh"]);
});

test("routing falls back to the classified tier's model as a last resort when nothing anywhere is healthy, and warns", async () => {
  const only = model("prov", "only-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "only-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [only] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  await fake.fire("after_provider_response", { status: 401, headers: {} }, ctx);
  fake.setModelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([only]);
  expect(ctx.notifications.some((n) => n.type === "warning" && n.message.includes("unavailable"))).toBe(true);
});

test("the last-resort fallback labels the model with the tier it actually belongs to, not the (unconfigured) resolved tier", async () => {
  // Only "high" is configured; "medium" has nothing. resolveEffortTier falls back to the
  // literal "medium" when nothing between the classified level and medium has models, so
  // pickForTier can be called with a tier that itself has zero configured entries. When that
  // happens and the only real fallback model comes from a *different* tier (high), the
  // returned tier must reflect that model's real tier - otherwise the wrong thinking level
  // gets applied to it.
  const high = model("prov", "high-model");
  await writeConfig({ efforts: { high: { models: [{ provider: "prov", id: "high-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [high], classify: () => "high" });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  // First turn: classified "high", routes normally to the only configured model.
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([high]);
  expect(fake.thinkingLevelCalls).toEqual(["high"]);

  // It then fails, which also makes it unhealthy as the classifier - so the next turn's level
  // defaults straight to "medium" without even running classification, and with nothing above
  // it healthy either (high is now the only tier and it just failed), forcing the cross-tier
  // last-resort fallback.
  await fake.fire("after_provider_response", { status: 401, headers: {} }, ctx);
  fake.setModelCalls.length = 0;
  fake.thinkingLevelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([high]);
  // Must be labeled "high" (where the model actually lives), not "medium" (the resolved-but-
  // unconfigured tier that triggered the fallback).
  expect(fake.thinkingLevelCalls).toEqual(["high"]);
});

test("a recorded failure fails over to the next configured model in the same tier", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a, b] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([a]);

  // model-a gets rate limited.
  await fake.fire("after_provider_response", { status: 429, headers: {} }, ctx);
  fake.setModelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([b]);
});

test("a message-level provider error (no distinct HTTP failure status) still fails over on the next turn", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a, b] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([a]);

  // The HTTP response came back 200, so after_provider_response never fires as a failure -
  // the error only shows up once Pi finalizes the assistant message.
  await fake.fire(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "Codex error: The usage limit has been reached",
      },
    },
    ctx,
  );
  fake.setModelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([b]);
});

test("an aborted (user-cancelled) message does not count as a provider failure", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a, b] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  await fake.fire("message_end", { message: { role: "assistant", stopReason: "aborted" } }, ctx);
  fake.setModelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([a]);
});

test("error-shaped user cancellation never triggers runtime fallback", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  for (const errorMessage of [
    "This operation was aborted",
    "Request was aborted",
  ]) {
    const fake = createFakePi();
    await autoRouter(fake.pi);
    const ctx = fakeCtx({
      modelRegistry: fakeModelRegistry({ models: [a, b] }),
      currentModel: fake.currentModel,
    });
    await fake.fire("session_start", {}, ctx);
    await selectAuto(fake, ctx);
    await fake.fire("before_agent_start", { prompt: "do the work" }, ctx);
    await fake.fire(
      "message_end",
      {
        message: { role: "assistant", stopReason: "error", errorMessage },
      },
      ctx,
    );
    await fake.fire("agent_settled", {}, ctx);
    expect(fake.sentMessages).toEqual([]);
    expect(fake.currentModel.value?.provider).toBe("auto");
  }
});

test("Auto continues a failed request on the next configured model after core retries settle", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a, b] }),
    currentModel: fake.currentModel,
  });
  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "do the work" }, ctx);

  await fake.fire(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503: Endpoint is unavailable",
      },
    },
    ctx,
  );
  await fake.fire("agent_settled", {}, ctx);

  expect(fake.currentModel.value).toBe(b);
  expect(fake.sentMessages).toHaveLength(1);
  expect(fake.sentMessages[0]?.message).toMatchObject({
    customType: "vessup:auto-router:fallback",
    display: false,
    details: {
      failedModel: "prov/model-a",
      fallbackModel: "prov/model-b",
    },
  });
  expect(fake.sentMessages[0]?.options).toEqual({
    triggerTurn: true,
    deliverAs: "followUp",
  });

  // The fallback must not consume the preflight route for the next real user
  // prompt. (Custom continuations do not emit before_agent_start.)
  fake.setModelCalls.length = 0;
  await fake.fire("before_agent_start", { prompt: "next real prompt" }, ctx);
  expect(fake.setModelCalls).toEqual([b]);
});

test("an explicit model selection wins while runtime fallback is applying", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  const manual = model("prov", "manual");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  let releaseFallback!: (success: boolean) => void;
  const fallbackBlocked = new Promise<boolean>((resolve) => {
    releaseFallback = resolve;
  });
  const fake = createFakePi({
    setModelResult: (selected) =>
      selected.id === "model-b" ? fallbackBlocked : true,
  });
  await autoRouter(fake.pi);
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a, b, manual] }),
    currentModel: fake.currentModel,
  });
  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "do the work" }, ctx);
  await fake.fire(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503: Endpoint is unavailable",
      },
    },
    ctx,
  );

  const settling = fake.fire("agent_settled", {}, ctx);
  while (!fake.setModelCalls.includes(b)) await Bun.sleep(0);
  fake.currentModel.value = manual;
  await fake.fire(
    "model_select",
    { model: manual, previousModel: a, source: "set" },
    ctx,
  );
  releaseFallback(true);
  await settling;

  expect(fake.currentModel.value).toBe(manual);
  expect(fake.setModelCalls.at(-1)).toBe(manual);
  expect(fake.sentMessages).toEqual([]);
});

test("Auto does not fallback when Pi's built-in retry eventually succeeds", async () => {
  const a = model("prov", "model-a");
  const b = model("prov", "model-b");
  await writeConfig({
    efforts: {
      medium: {
        models: [
          { provider: "prov", id: "model-a" },
          { provider: "prov", id: "model-b" },
        ],
      },
    },
  });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [a, b] }),
    currentModel: fake.currentModel,
  });
  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("before_agent_start", { prompt: "do the work" }, ctx);
  await fake.fire(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503: Endpoint is unavailable",
      },
    },
    ctx,
  );
  await fake.fire(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "stop",
        usage: { input: 1, output: 1 },
      },
    },
    ctx,
  );
  await fake.fire("agent_settled", {}, ctx);

  expect(fake.sentMessages).toEqual([]);
  expect(fake.currentModel.value?.provider).toBe("auto");
});

test("router-observed usage is tracked for a manually-selected configured model, not just ones Auto routed to", async () => {
  const a = model("prov", "model-a");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  // The user picks model-a straight from /model - Auto is never engaged.
  fake.currentModel.value = a;

  await fake.fire(
    "message_end",
    { message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5, cost: { total: 0.01 } } } },
    ctx,
  );

  await fake.runCommand("usage", "", ctx);
  const notified = ctx.notifications.at(-1)?.message ?? "";
  expect(notified).toContain("1 req");
});

test("router-observed failures are tracked for a manually-selected configured model too", async () => {
  const a = model("prov", "model-a");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  fake.currentModel.value = a;

  await fake.fire("after_provider_response", { status: 429, headers: {} }, ctx);

  await fake.runCommand("usage", "", ctx);
  const notified = ctx.notifications.at(-1)?.message ?? "";
  expect(notified).toContain("cooldown");
});

test("usage from a model that isn't configured anywhere in autoRouter is not tracked", async () => {
  const a = model("prov", "model-a");
  const unrelated = model("other", "unrelated-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a, unrelated] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  fake.currentModel.value = unrelated;

  await fake.fire(
    "message_end",
    { message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5, cost: { total: 0.01 } } } },
    ctx,
  );

  await fake.runCommand("usage", "", ctx);
  const notified = ctx.notifications.at(-1)?.message ?? "";
  expect(notified).toContain("prov/model-a");
  expect(notified).not.toContain("unrelated-model");
});

test("manually picking a real model while Auto is active turns Auto off", async () => {
  const a = model("prov", "model-a");
  const manual = model("prov", "manual-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [a, manual] });
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  await fake.fire("model_select", { model: manual, previousModel: a, source: "set" }, ctx);
  fake.setModelCalls.length = 0;

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);
  expect(fake.setModelCalls).toEqual([]);
});

test("deactivating Auto removes its footer badge", async () => {
  const a = model("prov", "model-a");
  const manual = model("prov", "manual-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "model-a" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [a, manual] }), currentModel: fake.currentModel });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");

  await fake.fire("model_select", { model: manual, previousModel: a, source: "set" }, ctx);
  expect(fake.footerEvents.at(-1)).toMatchObject({ remove: true });
});

test("Auto never falls back to an unconfigured catalog model", async () => {
  await writeConfig({ efforts: {} });
  const stray = model("anthropic", "claude-fable-5");
  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [stray] }),
    currentModel: fake.currentModel,
  });

  await fake.fire("session_start", {}, ctx);
  await selectAuto(fake, ctx);
  fake.currentModel.value = stray;
  await expect(
    fake.fire("before_agent_start", { prompt: "anything" }, ctx),
  ).rejects.toThrow("Auto could not route this prompt");

  expect(fake.setModelCalls).toEqual([AUTO_PLACEHOLDER]);
  expect(
    ctx.notifications.some((n) => n.message.includes("no configured models")),
  ).toBe(true);
});

test("queued Auto turns stop when no configured model resolves", async () => {
  await writeConfig({ efforts: {} });
  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [] }),
    currentModel: fake.currentModel,
  });

  await fake.fire("session_start", {}, ctx);
  await fake.fire(
    "input",
    { text: "queued prompt", streamingBehavior: "followUp" },
    ctx,
  );

  await expect(
    fake.fire("before_agent_start", { prompt: "queued prompt" }, ctx),
  ).rejects.toThrow("Auto could not route this prompt");
  expect(fake.setModelCalls).toEqual([]);
});

test("Auto reports configured but unavailable models accurately", async () => {
  await writeConfig({
    efforts: {
      medium: { models: [{ provider: "prov", id: "stale-model" }] },
    },
  });
  const fake = createFakePi();
  await autoRouter(fake.pi);
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: fakeModelRegistry({ models: [] }),
    currentModel: fake.currentModel,
  });

  await fake.fire("session_start", {}, ctx);
  await expect(
    fake.fire("before_agent_start", { prompt: "anything" }, ctx),
  ).rejects.toThrow("Auto could not route this prompt");

  const warning = ctx.notifications.find(({ type }) => type === "warning")?.message ?? "";
  expect(warning).toContain("configured models");
  expect(warning).toContain("model IDs");
  expect(warning).toContain("provider credentials");
  expect(warning).not.toContain("no configured models yet");
});

test(
  "active Auto reroutes instead of reusing a real model left after a failed turn",
  async () => {
    const configured = model("prov", "configured-model");
    const stale = model("anthropic", "claude-fable-5");
    await writeConfig({
      efforts: {
        medium: { models: [{ provider: "prov", id: "configured-model" }] },
      },
    });

    const fake = createFakePi();
    await autoRouter(fake.pi);
    const ctx = fakeCtx({
      modelRegistry: fakeModelRegistry({ models: [configured, stale] }),
      currentModel: fake.currentModel,
    });

    await fake.fire("session_start", {}, ctx);
    await selectAuto(fake, ctx);
    fake.currentModel.value = stale;
    fake.setModelCalls.length = 0;

    await fake.fire("input", { text: "next prompt" }, ctx);

    expect(fake.setModelCalls).toEqual([configured]);
  },
);

test("/usage with no configured models notifies instead of throwing", async () => {
  const fake = createFakePi();
  await autoRouter(fake.pi);
  const ctx = fakeCtx({ modelRegistry: fakeModelRegistry({ models: [] }) });

  await fake.runCommand("usage", "", ctx);
  expect(ctx.notifications.some((n) => n.message.includes("no configured models"))).toBe(true);
});

test("session_start on a cleanly-idle Auto session leaves the placeholder selected", async () => {
  const already = model("prov", "already-selected");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "already-selected" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [already] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    entries: [{ type: "custom", customType: "vessup:auto-router:active", data: { enabled: true } }],
  });

  await fake.fire("session_start", {}, ctx);

  expect(fake.setModelCalls).toEqual([]);
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");
});

test("a brand-new session whose defaultModel is auto/auto routes on the first turn with no prior /model pick or session entries", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "medium-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [medium] });
  // No `model_select` for Auto ever fired, and no session entries exist - this is what a
  // brand-new session looks like when `defaultProvider`/`defaultModel` are set to "auto" in
  // global settings rather than picked interactively.
  fake.currentModel.value = AUTO_PLACEHOLDER;
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel, entries: [] });

  await fake.fire("session_start", {}, ctx);
  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([medium]);
  expect(ctx.model).toEqual(medium);
});

test("before_agent_start routes for real even if autoActive's own bookkeeping never saw the placeholder become active", async () => {
  const medium = model("prov", "medium-model");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "medium-model" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [medium] });
  fake.currentModel.value = AUTO_PLACEHOLDER;
  // Deliberately no `session_start` and no `model_select` at all here - autoActive is stuck at
  // its initial `false`. Whatever caused that desync (a timing race, a code path we haven't
  // accounted for), `ctx.model` already being the inert placeholder right before dispatch is
  // itself proof a real request is about to fail, and that must be enough to route for real.
  const ctx = fakeCtx({ modelRegistry: registry, currentModel: fake.currentModel, entries: [] });

  await fake.fire("before_agent_start", { prompt: "anything" }, ctx);

  expect(fake.setModelCalls).toEqual([medium]);
  expect(ctx.model).toEqual(medium);
  expect(fake.appendedEntries).toContainEqual({
    type: "vessup:auto-router:active",
    data: { enabled: true },
  });

  // And the self-heal sticks: the next turn's placeholder-revert and routing both still work.
  await fake.fire("agent_settled", {}, ctx);
  expect(ctx.model).toEqual(AUTO_PLACEHOLDER);
});

test("session_start restored mid-turn (e.g. after a crash) reverts back to the Auto placeholder", async () => {
  const already = model("prov", "already-selected");
  await writeConfig({ efforts: { medium: { models: [{ provider: "prov", id: "already-selected" }] } } });

  const fake = createFakePi();
  await autoRouter(fake.pi);
  const registry = fakeModelRegistry({ models: [already] });
  fake.currentModel.value = already;
  const ctx = fakeCtx({
    modelRegistry: registry,
    currentModel: fake.currentModel,
    thinkingLevel: "medium",
    entries: [{ type: "custom", customType: "vessup:auto-router:active", data: { enabled: true } }],
  });

  await fake.fire("session_start", {}, ctx);

  expect(fake.setModelCalls).toEqual([AUTO_PLACEHOLDER]);
  expect(ctx.model).toEqual(AUTO_PLACEHOLDER);
  // Unpinned (no `pinnedTier` in the persisted entry), so the badge reflects the adaptive
  // selection, not `ctx.thinkingLevel` left over from whatever was mid-flight at the crash.
  expect(lastFooterBadge(fake.footerEvents)).toBe("Auto (auto)");
});
