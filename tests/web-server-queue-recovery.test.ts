import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  join,
} from "node:path";
import {
  browserSocket,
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

test("Stop acknowledges delivery without waiting for agent teardown", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-stop-ack-test-"));
  const statePath = join(tempDir, "web", "server.json");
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
  const sessionId = `stop-${crypto.randomUUID()}`;
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  let resolveAbortDelivered!: () => void;
  const abortDelivered = new Promise<void>((resolve) => {
    resolveAbortDelivered = resolve;
  });
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      command?: { type?: string };
    };
    if (message.type === "agent.command" && message.command?.type === "abort")
      resolveAbortDelivered();
    // Deliberately never acknowledge the agent command. The daemon should have
    // already acknowledged socket delivery to the browser.
  };
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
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
      reject(new Error("Stop acknowledgement agent socket failed"));
  });
  const registrationDeadline = Date.now() + 3_000;
  while (Date.now() < registrationDeadline) {
    const catalog = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
      (response) => response.json(),
    )) as { sessions: Array<{ id: string }> };
    if (catalog.sessions.some((session) => session.id === sessionId)) break;
    await Bun.sleep(25);
  }
  try {
    const result = await Promise.race([
      sessionCommand(`ws://127.0.0.1:${port}/ws/client`, sessionId, {
        type: "abort",
      }),
      Bun.sleep(2_000).then(() => {
        throw new Error("Stop waited for agent teardown");
      }),
    ]);
    expect(result).toEqual({ accepted: true });
    await Promise.race([
      abortDelivered,
      Bun.sleep(2_000).then(() => {
        throw new Error("Stop was acknowledged without being delivered");
      }),
    ]);
  } finally {
    agent.close();
  }
}, 10_000);

test("an idle native session flushes its restored web follow-up queue on hello", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-restored-queue-test-"));
  const statePath = join(tempDir, "web", "server.json");
  const sessionId = `restored-${crypto.randomUUID()}`;
  await mkdir(join(tempDir, "web"), { recursive: true });
  await writeFile(
    join(tempDir, "web", "queues.json"),
    JSON.stringify({
      version: 1,
      queues: {
        [sessionId]: [
          { id: "restored-follow-up", message: "deliver after reconnect" },
        ],
      },
    }),
  );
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
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  const delivered = new Promise<{
    type?: string;
    message?: string;
    streamingBehavior?: string;
  }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("restored queue was not flushed after hello")),
      5_000,
    );
    agent.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: {
          type?: string;
          message?: string;
          streamingBehavior?: string;
        };
      };
      if (
        frame.type !== "agent.command" ||
        frame.command?.type !== "prompt" ||
        !frame.requestId
      )
        return;
      clearTimeout(timeout);
      agent.send(
        JSON.stringify({
          type: "agent.response",
          requestId: frame.requestId,
          success: true,
        }),
      );
      resolve(frame.command);
    };
    agent.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("native agent websocket failed"));
    };
  });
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
    agent.onerror = () => reject(new Error("native agent websocket failed"));
  });
  expect(await delivered).toEqual({
    type: "prompt",
    message: "deliver after reconnect",
    streamingBehavior: "followUp",
  });
  agent.close();
}, 10_000);

test("a visible client can resynchronize a durable queue after a missed reconnect update", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-queue-sync-test-"));
  const statePath = join(tempDir, "web", "server.json");
  const sessionId = `queue-sync-${crypto.randomUUID()}`;
  const expectedQueue = [
    { id: "still-durable", message: "remain visible after wake" },
  ];
  await mkdir(join(tempDir, "web"), { recursive: true });
  await writeFile(
    join(tempDir, "web", "queues.json"),
    JSON.stringify({ version: 2, queues: { [sessionId]: expectedQueue } }),
  );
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
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: {
            id: sessionId,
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
    agent.onerror = () => reject(new Error("queue sync agent failed"));
  });
  const synchronized = await new Promise<unknown[]>((resolve, reject) => {
    const socket = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
    let queueSnapshots = 0;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("queue resynchronization timed out"));
    }, 5_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data)) as {
        type?: string;
        event?: { type?: string; queue?: unknown[] };
      };
      if (frame.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (frame.event?.type !== "web_queue_update") return;
      queueSnapshots++;
      if (queueSnapshots === 1)
        socket.send(
          JSON.stringify({
            type: "client.sync_queue",
            requestId: "wake-sync",
            sessionId,
          }),
        );
      else {
        clearTimeout(timeout);
        socket.close();
        resolve(frame.event.queue ?? []);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("queue sync client failed"));
    };
  });
  expect(synchronized).toEqual(expectedQueue);
  expect(await Bun.file(join(tempDir, "web", "queues.json")).json()).toEqual({
    version: 2,
    queues: { [sessionId]: expectedQueue },
  });
  agent.close();
}, 10_000);

test("restored uncertain delivery is never automatic and requires explicit reconciliation", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-uncertain-queue-test-"));
  const statePath = join(tempDir, "web", "server.json");
  const sessionId = `uncertain-${crypto.randomUUID()}`;
  await mkdir(join(tempDir, "web"), { recursive: true });
  await writeFile(
    join(tempDir, "web", "queues.json"),
    JSON.stringify({
      version: 2,
      queues: {
        [sessionId]: [
          {
            id: "maybe-sent",
            message: "perform once",
            deliveryState: "delivering",
          },
          { id: "following", message: "must remain blocked" },
        ],
      },
    }),
  );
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
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  let prompts = 0;
  agent.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data)) as { command?: { type?: string } };
    if (frame.command?.type === "prompt") prompts++;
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
      resolve();
    };
    agent.onerror = () => reject(new Error("agent failed"));
  });
  const queuePath = join(tempDir, "web", "queues.json");
  const result = await new Promise<{
    uncertain: boolean;
    fabricatedRejected: boolean;
    rejected: boolean;
    persistenceRejected: boolean;
    unchangedRejected: boolean;
    queue: unknown[];
  }>((resolve, reject) => {
    const socket = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
    let uncertain = false;
    let fabricatedRejected = false;
    let rejected = false;
    let persistenceRejected = false;
    let unchangedRejected = false;
    let tested = false;
    const timeout = setTimeout(
      () => reject(new Error("uncertain reconciliation timed out")),
      5000,
    );
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = async ({ data }) => {
      const frame = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        event?: { type?: string; phase?: string; queue?: unknown[] };
      };
      if (frame.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (
        frame.event?.type === "web_queue_delivery" &&
        frame.event.phase === "uncertain"
      )
        uncertain = true;
      if (
        !tested &&
        frame.event?.type === "web_queue_update" &&
        Array.isArray(frame.event.queue) &&
        frame.event.queue.length === 2
      ) {
        tested = true;
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: "fabricated",
            sessionId,
            command: {
              type: "replace_queue",
              queue: [
                ...frame.event.queue,
                {
                  id: "fabricated",
                  message: "never sent",
                  deliveryState: "delivering",
                },
              ],
            },
          }),
        );
      }
      if (frame.requestId === "fabricated" && frame.success === false) {
        fabricatedRejected = true;
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: "ordinary",
            sessionId,
            command: {
              type: "replace_queue",
              queue: [{ id: "following", message: "must remain blocked" }],
            },
          }),
        );
      }
      if (frame.requestId === "ordinary" && frame.success === false) {
        rejected = true;
        try {
          await rm(queuePath, { recursive: true, force: true });
          await mkdir(queuePath);
        } catch (error) {
          clearTimeout(timeout);
          socket.close();
          reject(error);
          return;
        }
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: "discard-fails",
            sessionId,
            command: {
              type: "reconcile_queue",
              itemId: "maybe-sent",
              action: "discard",
            },
          }),
        );
      }
      if (frame.requestId === "discard-fails" && frame.success === false) {
        persistenceRejected = true;
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: "unchanged",
            sessionId,
            command: {
              type: "replace_queue",
              queue: [{ id: "following", message: "must remain blocked" }],
            },
          }),
        );
      }
      if (frame.requestId === "unchanged" && frame.success === false) {
        unchangedRejected = true;
        await rm(queuePath, { recursive: true, force: true });
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: "discard",
            sessionId,
            command: {
              type: "reconcile_queue",
              itemId: "maybe-sent",
              action: "discard",
            },
          }),
        );
      }
      if (
        unchangedRejected &&
        frame.event?.type === "web_queue_update" &&
        frame.event.queue?.length === 1
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve({
          uncertain,
          fabricatedRejected,
          rejected,
          persistenceRejected,
          unchangedRejected,
          queue: frame.event.queue,
        });
      }
    };
  });
  await Bun.sleep(100);
  expect(result.uncertain).toBe(true);
  expect(result.fabricatedRejected).toBe(true);
  expect(result.rejected).toBe(true);
  expect(result.persistenceRejected).toBe(true);
  expect(result.unchangedRejected).toBe(true);
  expect(result.queue).toEqual([
    { id: "following", message: "must remain blocked" },
  ]);
  expect(prompts).toBe(0);
  agent.close();
}, 10_000);

