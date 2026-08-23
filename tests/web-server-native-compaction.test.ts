import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserSocket,
  semanticHistory,
  sessionCommand,
  waitForState,
} from "./web-server-test-helpers.ts";

let child: Bun.Subprocess | undefined;
let evictedDaemon: Bun.Subprocess | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  if (child) {
    child.kill("SIGTERM");
    await child.exited.catch(() => undefined);
    child = undefined;
  }
  if (evictedDaemon) {
    try {
      evictedDaemon.kill("SIGKILL");
      await evictedDaemon.exited.catch(() => undefined);
    } catch {
      // Already gone via eviction.
    }
    evictedDaemon = undefined;
  }
  if (tempDir) {
    const directory = tempDir;
    tempDir = undefined;
    await rm(directory, { recursive: true, force: true });
  }
});

test("native sessions route the web /compact command with optional instructions", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-native-compact-test-"));
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const sessionId = `compact-${crypto.randomUUID()}`;
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
            cwd: tempDir,
            status: "idle",
            source: "tui",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
          },
          entries: [],
        }),
      );
      resolve();
    };
    agent.onerror = () => reject(new Error("compact agent websocket failed"));
  });
  const command = new Promise<{
    requestId: string;
    customInstructions?: string;
  }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("compact command was not routed to native Pi")),
      3_000,
    );
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string; customInstructions?: string };
      };
      if (
        message.type !== "agent.command" ||
        !message.requestId ||
        message.command?.type !== "compact"
      )
        return;
      clearTimeout(timeout);
      agent.send(
        JSON.stringify({
          type: "agent.history",
          sessionId,
          entries: [
            {
              type: "compaction",
              id: "compact-1",
              timestamp: new Date().toISOString(),
              summary: "Context compacted by the test",
            },
          ],
        }),
      );
      // Mirror the real native bridge: emit compaction_end before acking so the
      // web server can broadcast "Compaction complete." to subscribed clients.
      agent.send(
        JSON.stringify({
          type: "agent.event",
          sessionId,
          event: {
            type: "compaction_end",
            reason: "manual",
            aborted: false,
            willRetry: false,
          },
        }),
      );
      resolve({
        requestId: message.requestId,
        customInstructions: message.command.customInstructions,
      });
    };
  });
  const result = new Promise<string | undefined>((resolve, reject) => {
    const client = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
    const requestId = crypto.randomUUID();
    let completionNotice: string | undefined;
    let responseError: string | undefined;
    let responded = false;
    let settled = false;
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("compact client response timed out"));
    }, 5_000);
    const finish = () => {
      if (settled) return;
      // The completion notice is broadcast from the compaction_end handler and
      // the command response arrives once the agent acks; accept either order.
      if (!responseError && (!responded || completionNotice === undefined))
        return;
      clearTimeout(timeout);
      client.close();
      settled = true;
      if (responseError) reject(new Error(responseError));
      else resolve(completionNotice);
    };
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        error?: string;
        event?: {
          type?: string;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
      };
      if (message.type === "server.snapshot") {
        client.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "/compact preserve file names",
            images: [],
          }),
        );
      }
      if (
        message.type === "server.event" &&
        message.event?.type === "message_end"
      ) {
        completionNotice = message.event.message?.content?.find(
          (part) => part.type === "text",
        )?.text;
        finish();
      }
      if (message.type !== "server.response" || message.requestId !== requestId)
        return;
      responded = true;
      if (!message.success) responseError = message.error ?? "compact failed";
      finish();
    };
  });
  const routed = await command;
  expect(routed.customInstructions).toBe("preserve file names");
  agent.send(
    JSON.stringify({
      type: "agent.response",
      requestId: routed.requestId,
      success: true,
      data: { accepted: true },
    }),
  );
  expect(await result).toBe("Compaction complete.");
  const compactedHistory = JSON.stringify(
    await semanticHistory(`ws://127.0.0.1:${port}/ws/client`, sessionId),
  );
  expect(compactedHistory).toContain("Context compacted by the test");
  agent.close();
}, 10_000);

test("failed native compactions do not announce completion", async () => {
  tempDir = await mkdtemp(
    join(tmpdir(), "pi-kit-native-compact-failure-test-"),
  );
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const sessionId = `compact-failure-${crypto.randomUUID()}`;
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
            cwd: tempDir,
            status: "idle",
            source: "tui",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
          },
          entries: [],
        }),
      );
      resolve();
    };
    agent.onerror = () =>
      reject(new Error("compact failure agent websocket failed"));
  });
  await Bun.sleep(25);
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string };
    };
    if (message.type !== "agent.command" || message.command?.type !== "compact")
      return;
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId,
        event: {
          type: "compaction_start",
          reason: "manual",
          startedAt: Date.now(),
          willRetry: false,
        },
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId,
        event: {
          type: "compaction_end",
          reason: "manual",
          aborted: false,
          willRetry: false,
          errorMessage: "Summarization failed: Connection error.",
        },
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.response",
        requestId: message.requestId,
        success: false,
        error: "Summarization failed: Connection error.",
      }),
    );
  };
  const result = await new Promise<{
    success: boolean;
    error?: string;
    completionNotice?: string;
  }>((resolve, reject) => {
    const client = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
    const requestId = crypto.randomUUID();
    let responded = false;
    let response: { success: boolean; error?: string } | undefined;
    let completionNotice: string | undefined;
    let sent = false;
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("failed compact response timed out"));
    }, 5_000);
    const finish = () => {
      if (!responded || !response) return;
      clearTimeout(timeout);
      client.close();
      resolve({ ...response, completionNotice });
    };
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        error?: string;
        event?: {
          type?: string;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
      };
      if (message.type === "server.snapshot" && !sent) {
        sent = true;
        client.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "/compact",
            images: [],
          }),
        );
      }
      if (
        message.type === "server.event" &&
        message.event?.type === "message_end"
      ) {
        completionNotice = message.event.message?.content?.find(
          (part) => part.type === "text",
        )?.text;
      }
      if (message.type !== "server.response" || message.requestId !== requestId)
        return;
      responded = true;
      response = {
        success: message.success === true,
        error: message.error,
      };
      finish();
    };
    client.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("failed compact client websocket failed"));
    };
  });
  expect(result.success).toBe(false);
  expect(result.error).toBe("Summarization failed: Connection error.");
  expect(result.completionNotice).toBeUndefined();
  agent.close();
}, 10_000);

test("native sessions route web clear and announce completion", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-native-clear-test-"));
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const sessionId = `clear-${crypto.randomUUID()}`;
  const socketUrl = `ws://127.0.0.1:${port}`;
  const agent = new WebSocket(`${socketUrl}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
            cwd: tempDir,
            status: "idle",
            source: "tui",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
          },
          entries: [],
        }),
      );
      resolve();
    };
    agent.onerror = () => reject(new Error("clear agent websocket failed"));
  });

  const routed = new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("clear command was not routed to native Pi")),
      3_000,
    );
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string };
      };
      if (
        message.type !== "agent.command" ||
        !message.requestId ||
        message.command?.type !== "clear"
      )
        return;
      clearTimeout(timeout);
      resolve(message.requestId);
    };
  });
  const result = new Promise<{
    response: unknown;
    completion: string | undefined;
  }>((resolve, reject) => {
    const client = browserSocket(`${socketUrl}/ws/client`);
    const requestId = crypto.randomUUID();
    let sent = false;
    let response: unknown;
    let completion: string | undefined;
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("native clear response timed out"));
    }, 5_000);
    const finish = () => {
      if (response === undefined || completion === undefined) return;
      clearTimeout(timeout);
      client.close();
      resolve({ response, completion });
    };
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        data?: unknown;
        error?: string;
        event?: {
          type?: string;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
      };
      if (message.type === "server.snapshot")
        client.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (message.type === "server.history" && !sent) {
        sent = true;
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "/clear",
            images: [],
          }),
        );
      }
      if (
        message.type === "server.event" &&
        message.event?.type === "message_end"
      ) {
        completion = message.event.message?.content?.find(
          (part) => part.type === "text",
        )?.text;
        finish();
      }
      if (message.type !== "server.response" || message.requestId !== requestId)
        return;
      if (!message.success) {
        clearTimeout(timeout);
        client.close();
        reject(new Error(message.error ?? "native clear failed"));
        return;
      }
      response = message.data;
      finish();
    };
  });
  const requestId = await routed;
  agent.send(
    JSON.stringify({
      type: "agent.response",
      requestId,
      success: true,
      data: { cleared: true },
    }),
  );
  expect(await result).toEqual({
    response: { cleared: true },
    completion: "Context cleared.",
  });
  const invalidClear = new Promise<string>((resolve, reject) => {
    const client = browserSocket(`${socketUrl}/ws/client`);
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("invalid clear response timed out"));
    }, 3_000);
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        error?: string;
      };
      if (message.type === "server.snapshot") {
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "/clear unexpected",
            images: [],
          }),
        );
        return;
      }
      if (message.type !== "server.response" || message.requestId !== requestId)
        return;
      clearTimeout(timeout);
      client.close();
      if (message.success) reject(new Error("invalid clear was accepted"));
      else resolve(message.error ?? "");
    };
  });
  await expect(invalidClear).resolves.toBe("/clear does not accept arguments");
  agent.close();
}, 10_000);

test("web reload survives a native bridge reconnect", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-native-reload-test-"));
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const sessionId = `reload-${crypto.randomUUID()}`;
  const socketUrl = `ws://127.0.0.1:${port}`;
  const connectAgent = async () => {
    const agent = new WebSocket(`${socketUrl}/ws/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.onopen = () => {
        agent.send(
          JSON.stringify({
            type: "agent.hello",
            session: {
              id: sessionId,
              cwd: tempDir,
              status: "idle",
              source: "tui",
              createdAt: Date.now(),
              updatedAt: Date.now(),
              messageCount: 0,
            },
            entries: [],
          }),
        );
        resolve();
      };
      agent.onerror = () => reject(new Error("reload agent websocket failed"));
    });
    return agent;
  };
  const firstAgent = await connectAgent();
  await Bun.sleep(25);
  const result = new Promise<unknown>((resolve, reject) => {
    const client = browserSocket(`${socketUrl}/ws/client`);
    const clientRequestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("native reload response timed out"));
    }, 5_000);
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        data?: unknown;
      };
      if (message.type === "server.snapshot") {
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId: clientRequestId,
            sessionId,
            message: "/reload",
            images: [],
          }),
        );
      }
      if (
        message.type !== "server.response" ||
        message.requestId !== clientRequestId
      )
        return;
      clearTimeout(timeout);
      client.close();
      message.success
        ? resolve(message.data)
        : reject(new Error("native reload failed"));
    };
  });
  const agentCommand = await new Promise<{
    requestId: string;
    command: { type: string };
  }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("reload command was not routed to native Pi")),
      3_000,
    );
    firstAgent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string };
      };
      if (
        message.type !== "agent.command" ||
        !message.requestId ||
        message.command?.type !== "reload"
      )
        return;
      clearTimeout(timeout);
      resolve({
        requestId: message.requestId,
        command: { type: message.command.type },
      });
    };
  });
  firstAgent.close();
  await Bun.sleep(25);
  const replacementAgent = await connectAgent();
  replacementAgent.send(
    JSON.stringify({
      type: "agent.response",
      requestId: agentCommand.requestId,
      success: true,
      data: { reloaded: true },
    }),
  );
  expect(await result).toEqual({ reloaded: true });
  replacementAgent.close();
}, 10_000);

test("queued web reload waits for active subagents and executes as a control command", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-queued-reload-test-"));
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const sessionId = `queued-reload-${crypto.randomUUID()}`;
  const socketUrl = `ws://127.0.0.1:${port}`;
  const agent = new WebSocket(`${socketUrl}/ws/agent`);
  let reloadCommand: { requestId: string } | undefined;
  let resolveReload!: (value: { requestId: string }) => void;
  const reloadReceived = new Promise<{ requestId: string }>((resolve) => {
    resolveReload = resolve;
  });
  agent.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string };
    };
    if (
      frame.type === "agent.command" &&
      frame.requestId &&
      frame.command?.type === "reload"
    ) {
      reloadCommand = { requestId: frame.requestId };
      resolveReload(reloadCommand);
    }
  };
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
            cwd: tempDir,
            status: "idle",
            source: "tui",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
          },
          entries: [],
        }),
      );
      agent.send(
        JSON.stringify({
          type: "agent.subagents",
          sessionId,
          agents: [
            {
              id: "worker",
              status: "working",
              model: "test/model",
              effort: "high",
              turns: 1,
              currentTool: null,
              queued: 0,
              createdAt: 1,
              updatedAt: 2,
              completedAt: null,
              error: null,
            },
          ],
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        }),
      );
      resolve();
    };
    agent.onerror = () => reject(new Error("queued reload agent failed"));
  });
  const client = browserSocket(`${socketUrl}/ws/client`);
  const requestId = crypto.randomUUID();
  let sawQueued = false;
  let reloadCompletions = 0;
  let resolveAdmission!: () => void;
  let resolveEmpty!: () => void;
  const admitted = new Promise<void>((resolve) => {
    resolveAdmission = resolve;
  });
  const emptied = new Promise<void>((resolve) => {
    resolveEmpty = resolve;
  });
  client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
  client.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      success?: boolean;
      event?: {
        type?: string;
        queue?: Array<{ id?: string }>;
        message?: { content?: Array<{ text?: string }> };
      };
    };
    if (frame.type === "server.snapshot") {
      client.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      client.send(
        JSON.stringify({
          type: "client.prompt",
          requestId,
          sessionId,
          message: "/reload",
          images: [],
          streamingBehavior: "followUp",
        }),
      );
    }
    if (
      frame.type === "server.response" &&
      frame.requestId === requestId &&
      frame.success
    )
      resolveAdmission();
    if (
      frame.event?.type === "message_end" &&
      frame.event.message?.content?.some(
        (part) => part.text === "Reload complete.",
      )
    )
      reloadCompletions += 1;
    if (
      frame.event?.type === "web_queue_update" &&
      frame.event.queue?.some((item) => item.id === requestId)
    )
      sawQueued = true;
    if (
      sawQueued &&
      frame.event?.type === "web_queue_update" &&
      frame.event.queue?.length === 0
    )
      resolveEmpty();
  };
  await admitted;
  await Bun.sleep(50);
  expect(sawQueued).toBe(true);
  expect(reloadCommand).toBeUndefined();
  expect(reloadCompletions).toBe(0);
  await expect(
    sessionCommand(`${socketUrl}/ws/client`, sessionId, {
      type: "create_worktree",
      name: "blocked",
      repository: tempDir,
    }),
  ).rejects.toThrow("subagents to become idle");
  agent.send(
    JSON.stringify({
      type: "agent.subagents",
      sessionId,
      agents: [
        {
          id: "worker",
          status: "completed",
          model: "test/model",
          effort: "high",
          turns: 2,
          currentTool: null,
          queued: 0,
          createdAt: 1,
          updatedAt: 3,
          completedAt: 3,
          error: null,
        },
      ],
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    }),
  );
  const command = await Promise.race([
    reloadReceived,
    Bun.sleep(3_000).then(() => {
      throw new Error("queued reload was not delivered after settlement");
    }),
  ]);
  agent.send(
    JSON.stringify({
      type: "agent.response",
      requestId: command.requestId,
      success: true,
      data: { reloaded: true },
    }),
  );
  await Promise.race([
    emptied,
    Bun.sleep(3_000).then(() => {
      throw new Error("accepted queued reload was not removed");
    }),
  ]);
  expect(reloadCompletions).toBe(1);
  client.close();
  agent.close();
}, 10_000);
