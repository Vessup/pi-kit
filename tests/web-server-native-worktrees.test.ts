import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  dirname,
  join,
} from "node:path";
import {
  browserSocket,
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

test("native replacement recovery redirects a queue-free source session", async () => {
  tempDir = await mkdtemp(
    join(tmpdir(), "pi-kit-native-worktree-queue-recovery-"),
  );
  const agentDir = join(tempDir, "pi-agent");
  const webDir = join(tempDir, "web");
  const statePath = join(webDir, "server.json");
  const sourceId = `source-${crypto.randomUUID()}`;
  const replacementId = `replacement-${crypto.randomUUID()}`;
  const sourceFile = join(agentDir, "sessions", "source", `${sourceId}.jsonl`);
  const replacementFile = join(
    agentDir,
    "sessions",
    "replacement",
    `${replacementId}.jsonl`,
  );
  await mkdir(dirname(replacementFile), { recursive: true });
  await mkdir(webDir, { recursive: true });
  await writeFile(
    replacementFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: replacementId,
        timestamp: new Date().toISOString(),
        cwd: tempDir,
      }),
      JSON.stringify({
        type: "custom",
        id: crypto.randomUUID(),
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "vessup-replaced-session",
        data: {
          previousSessionId: sourceId,
          previousSessionFile: sourceFile,
          replacementSessionId: replacementId,
        },
      }),
    ].join("\n")}\n`,
  );
  await writeFile(
    join(webDir, "queues.json"),
    `${JSON.stringify({
      version: 2,
      queues: {
        [replacementId]: [
          { id: "replacement-queue", message: "from replacement" },
        ],
      },
    })}\n`,
  );
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const socketUrl = `ws://127.0.0.1:${port}`;
  const agent = new WebSocket(`${socketUrl}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: replacementId,
            file: replacementFile,
            cwd: tempDir,
            status: "working",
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
      reject(new Error("replacement recovery agent failed"));
  });
  await Bun.sleep(25);
  const redirected = new Promise<string | undefined>((resolve, reject) => {
    const observer = browserSocket(`${socketUrl}/ws/client`);
    const timeout = setTimeout(() => {
      observer.close();
      reject(new Error("queue-free replacement redirect timed out"));
    }, 3_000);
    observer.onopen = () =>
      observer.send(JSON.stringify({ type: "client.hello" }));
    observer.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        replacementSessionId?: string;
      };
      if (message.type === "server.snapshot") {
        observer.send(
          JSON.stringify({
            type: "client.subscribe",
            sessionId: replacementId,
          }),
        );
        setTimeout(
          () =>
            agent.send(
              JSON.stringify({
                type: "agent.session_replaced",
                previousSessionId: sourceId,
                previousSessionFile: sourceFile,
                replacementSessionId: replacementId,
              }),
            ),
          25,
        );
      }
      if (
        message.type !== "server.session_removed" ||
        message.sessionId !== sourceId
      )
        return;
      clearTimeout(timeout);
      observer.close();
      resolve(message.replacementSessionId);
    };
  });
  expect(await redirected).toBe(replacementId);
  expect(await Bun.file(join(webDir, "queues.json")).json()).toEqual({
    version: 2,
    queues: {
      [replacementId]: [
        { id: "replacement-queue", message: "from replacement" },
      ],
    },
  });
  agent.close();
}, 10_000);

test("native worktree switches survive the replacement bridge reconnect", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-native-worktree-test-"));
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
  const originalSessionId = `worktree-${crypto.randomUUID()}`;
  const replacementSessionId = `replacement-${crypto.randomUUID()}`;
  const originalSessionFile = join(
    tempDir,
    "pi-agent",
    "sessions",
    "source",
    `${originalSessionId}.jsonl`,
  );
  const replacementSessionFile = join(
    tempDir,
    "pi-agent",
    "sessions",
    "replacement",
    `${replacementSessionId}.jsonl`,
  );
  await mkdir(dirname(originalSessionFile), { recursive: true });
  await mkdir(dirname(replacementSessionFile), { recursive: true });
  await writeFile(
    originalSessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: originalSessionId, timestamp: new Date().toISOString(), cwd: tempDir })}\n`,
  );
  await writeFile(
    replacementSessionFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: replacementSessionId,
        timestamp: new Date().toISOString(),
        cwd: tempDir,
      }),
      JSON.stringify({
        type: "custom",
        id: crypto.randomUUID(),
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "vessup-replaced-session",
        data: {
          previousSessionId: originalSessionId,
          previousSessionFile: originalSessionFile,
          replacementSessionId,
        },
      }),
    ].join("\n")}\n`,
  );
  const socketUrl = `ws://127.0.0.1:${port}`;
  const connectAgent = async (sessionId: string, file?: string) => {
    const agent = new WebSocket(`${socketUrl}/ws/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.onopen = () => {
        agent.send(
          JSON.stringify({
            type: "agent.hello",
            session: {
              id: sessionId,
              file,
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
        reject(new Error("worktree agent websocket failed"));
    });
    return agent;
  };
  const firstAgent = await connectAgent(originalSessionId, originalSessionFile);
  await Bun.sleep(25);
  const command = new Promise<{
    requestId: string;
    command: {
      type: string;
      name?: string;
      repository?: string;
      branch?: string;
      startPoint?: string;
    };
  }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("worktree command was not routed to native Pi")),
      3_000,
    );
    firstAgent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: {
          type?: string;
          name?: string;
          repository?: string;
          branch?: string;
          startPoint?: string;
        };
      };
      if (
        message.type !== "agent.command" ||
        !message.requestId ||
        message.command?.type !== "create_worktree_v2"
      )
        return;
      clearTimeout(timeout);
      resolve({
        requestId: message.requestId,
        command: { ...message.command, type: message.command.type },
      });
    };
  });
  const result = new Promise<unknown>((resolve, reject) => {
    const client = browserSocket(`${socketUrl}/ws/client`);
    const clientRequestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error("native worktree response timed out"));
    }, 5_000);
    client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
    client.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        data?: unknown;
        error?: string;
      };
      if (message.type === "server.snapshot") {
        client.send(
          JSON.stringify({
            type: "client.prompt",
            requestId: clientRequestId,
            sessionId: originalSessionId,
            message: `/worktree pr-30 --repo ${tempDir} --branch tembo/cancel-builds --start-point origin/tembo/cancel-builds`,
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
        : reject(new Error(message.error ?? "native worktree failed"));
    };
  });
  const routed = await command;
  expect(routed.command).toEqual({
    type: "create_worktree_v2",
    name: "pr-30",
    repository: tempDir,
    branch: "tembo/cancel-builds",
    startPoint: "origin/tembo/cancel-builds",
  });
  firstAgent.close();
  await Bun.sleep(25);
  const replacementAgent = await connectAgent(
    replacementSessionId,
    replacementSessionFile,
  );
  let markObserverReady!: () => void;
  const observerReady = new Promise<void>((resolve) => {
    markObserverReady = resolve;
  });
  const removed = new Promise<{
    type?: string;
    sessionId?: string;
    replacementSessionId?: string;
  }>((resolve, reject) => {
    const observer = browserSocket(`${socketUrl}/ws/client`);
    const timeout = setTimeout(() => {
      observer.close();
      reject(new Error("source session removal was not broadcast"));
    }, 5_000);
    observer.onopen = () =>
      observer.send(JSON.stringify({ type: "client.hello" }));
    observer.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        replacementSessionId?: string;
      };
      if (message.type === "server.snapshot")
        observer.send(
          JSON.stringify({
            type: "client.subscribe",
            sessionId: replacementSessionId,
          }),
        );
      if (
        message.type === "server.history" &&
        message.sessionId === replacementSessionId
      )
        markObserverReady();
      if (
        message.type !== "server.session_removed" ||
        message.sessionId !== originalSessionId
      )
        return;
      clearTimeout(timeout);
      observer.close();
      resolve(message);
    };
  });
  await observerReady;
  await rm(originalSessionFile);
  // The missing-file reconciler must leave durable worktree replacements to the
  // replacement handshake so queued work can migrate instead of being discarded.
  await Bun.sleep(1_100);
  const beforeReplacement = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as { sessions: Array<{ id: string }> };
  expect(
    beforeReplacement.sessions.some(
      (session) => session.id === originalSessionId,
    ),
  ).toBe(true);
  replacementAgent.send(
    JSON.stringify({
      type: "agent.session_replaced",
      previousSessionId: originalSessionId,
      previousSessionFile: originalSessionFile,
      replacementSessionId,
    }),
  );
  expect(await removed).toEqual({
    type: "server.session_removed",
    sessionId: originalSessionId,
    replacementSessionId,
  });
  // Durable replacement markers are replayed after daemon/native reconnects.
  replacementAgent.send(
    JSON.stringify({
      type: "agent.session_replaced",
      previousSessionId: originalSessionId,
      previousSessionFile: originalSessionFile,
      replacementSessionId,
    }),
  );
  replacementAgent.send(
    JSON.stringify({
      type: "agent.response",
      requestId: routed.requestId,
      success: true,
      data: { sessionId: replacementSessionId },
    }),
  );
  expect(await result).toEqual({ sessionId: replacementSessionId });
  const catalog = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
    (response) => response.json(),
  )) as { sessions: Array<{ id: string }> };
  expect(
    catalog.sessions.some((session) => session.id === originalSessionId),
  ).toBe(false);
  expect(
    catalog.sessions.some((session) => session.id === replacementSessionId),
  ).toBe(true);
  replacementAgent.close();
}, 10_000);
