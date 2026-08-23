import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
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

test("resuming a selected saved session keeps its existing client subscription", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-resume-subscription-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const project = join(tempDir, "project");
  const fakeBin = join(tempDir, "bin");
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const sessionId = `resume-${crypto.randomUUID()}`;
  const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
  const abortDeliveryFile = join(tempDir, "abort-delivered");
  await writeFile(
    sessionFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        cwd: project,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        id: "saved-entry",
        type: "message",
        message: { role: "user", content: "saved history" },
      }),
    ].join("\n")}\n`,
  );
  const fakePi = join(fakeBin, "pi");
  await writeFile(
    fakePi,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const sessionId = ${JSON.stringify(sessionId)};
const sessionFile = ${JSON.stringify(sessionFile)};
const abortDeliveryFile = ${JSON.stringify(abortDeliveryFile)};
const entries = [{ id: "managed-entry", type: "message", message: { role: "assistant", content: "managed history" } }];
let reloadGeneration = 0;
let sessionName = "named session";
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  let data;
  if (request.type === "get_state") data = { sessionId, sessionFile, sessionName, messageCount: entries.length, isStreaming: false };
  else if (request.type === "get_entries") data = { entries, leafId: "managed-entry" };
  else if (request.type === "get_messages") data = { messages: entries.map((entry) => entry.message) };
  else if (request.type === "get_session_stats") data = {};
  else if (request.type === "get_commands") data = { commands: [{ name: "web-reload", description: "generation-" + reloadGeneration, source: "extension", sourceInfo: { path: "web-sessions.ts", scope: "temporary" } }] };
  else if (request.type === "set_session_name") sessionName = request.name || null;
  else if (request.type === "prompt" && request.message === "/web-reload") reloadGeneration += 1;
  else if (request.type === "abort") {
    await Bun.write(abortDeliveryFile, "delivered");
    continue;
  }
  process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data }) + "\\n");
  if (request.type === "set_session_name") process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
}
`,
  );
  await chmod(fakePi, 0o755);
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_WEB_RPC_BIN: fakePi,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);

  const socket = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
  let initialHistory!: () => void;
  const subscribed = new Promise<void>((resolve) => {
    initialHistory = resolve;
  });
  const resumedHistory = new Promise<unknown[]>((resolve, reject) => {
    let historyFrames = 0;
    const timeout = setTimeout(() => {
      socket.close();
      reject(
        new Error("resumed session did not reach the existing subscriber"),
      );
    }, 5_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        entries?: unknown[];
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (message.type !== "server.history" || message.sessionId !== sessionId)
        return;
      historyFrames += 1;
      if (historyFrames === 1) initialHistory();
      if (historyFrames === 2) {
        clearTimeout(timeout);
        socket.close();
        resolve(message.entries ?? []);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("resume subscription websocket failed"));
    };
  });
  await subscribed;
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions/resume`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: `http://127.0.0.1:${port}`,
    },
    body: JSON.stringify({ file: sessionFile }),
  });
  const responseBody = await response.text();
  if (response.status !== 201)
    throw new Error(`Resume failed with ${response.status}: ${responseBody}`);
  const managedHistory = await resumedHistory;
  expect(managedHistory).toHaveLength(1);
  expect(managedHistory[0]).toMatchObject({
    type: "message",
    message: { role: "assistant", content: "managed history" },
  });
  const initialCatalog = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((result) => result.json())) as {
    sessions: Array<{ id: string; name?: string }>;
  };
  expect(
    initialCatalog.sessions.find((session) => session.id === sessionId)?.name,
  ).toBe("named session");
  await sessionCommand(`ws://127.0.0.1:${port}/ws/client`, sessionId, {
    type: "set_session_name",
    name: "",
  });
  let clearedName: string | undefined = "named session";
  const clearDeadline = Date.now() + 3_000;
  while (Date.now() < clearDeadline && clearedName !== undefined) {
    await Bun.sleep(25);
    const catalog = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
      (result) => result.json(),
    )) as { sessions: Array<{ id: string; name?: string }> };
    clearedName = catalog.sessions.find(
      (session) => session.id === sessionId,
    )?.name;
  }
  expect(clearedName).toBeUndefined();

  const reloadResult = new Promise<{ response: unknown; confirmation: string }>(
    (resolve, reject) => {
      const reloadSocket = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
      const requestId = crypto.randomUUID();
      let promptSent = false;
      let response: unknown;
      let confirmation: string | undefined;
      const timeout = setTimeout(() => {
        reloadSocket.close();
        reject(new Error("resumed managed reload timed out"));
      }, 5_000);
      const finish = () => {
        if (response === undefined || confirmation === undefined) return;
        clearTimeout(timeout);
        reloadSocket.close();
        resolve({ response, confirmation });
      };
      reloadSocket.onopen = () =>
        reloadSocket.send(JSON.stringify({ type: "client.hello" }));
      reloadSocket.onmessage = ({ data }) => {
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
          reloadSocket.send(
            JSON.stringify({ type: "client.subscribe", sessionId }),
          );
        if (message.type === "server.history" && !promptSent) {
          promptSent = true;
          reloadSocket.send(
            JSON.stringify({
              type: "client.prompt",
              requestId,
              sessionId,
              message: "/reload",
              images: [],
            }),
          );
        }
        if (
          message.type === "server.event" &&
          message.event?.type === "message_end"
        ) {
          confirmation = message.event.message?.content?.find(
            (part) => part.type === "text",
          )?.text;
          finish();
        }
        if (
          message.type !== "server.response" ||
          message.requestId !== requestId
        )
          return;
        if (!message.success) {
          clearTimeout(timeout);
          reloadSocket.close();
          reject(new Error(message.error ?? "resumed managed reload failed"));
          return;
        }
        response = message.data;
        finish();
      };
    },
  );
  expect(await reloadResult).toEqual({
    response: { reloaded: true },
    confirmation: "Reload complete.",
  });
  const afterReload = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((result) => result.json())) as {
    sessions: Array<{ id: string; status: string }>;
  };
  expect(
    afterReload.sessions.find((session) => session.id === sessionId)?.status,
  ).toBe("idle");
  const abortResult = await Promise.race([
    sessionCommand(`ws://127.0.0.1:${port}/ws/client`, sessionId, {
      type: "abort",
    }),
    Bun.sleep(2_000).then(() => {
      throw new Error("managed Stop waited for an RPC response or refresh");
    }),
  ]);
  expect(abortResult).toEqual({ accepted: true });
  const deliveryDeadline = Date.now() + 2_000;
  while (Date.now() < deliveryDeadline) {
    try {
      if ((await readFile(abortDeliveryFile, "utf8")) === "delivered") break;
    } catch {
      // The fake runtime has not consumed the delivered frame yet.
    }
    await Bun.sleep(10);
  }
  expect(await readFile(abortDeliveryFile, "utf8")).toBe("delivered");

  const deleteStarted = performance.now();
  const origin = `http://127.0.0.1:${port}`;
  const deleted = await fetch(
    `${origin}/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      headers: { Origin: origin },
    },
  );
  expect(deleted.status).toBe(200);
  expect(performance.now() - deleteStarted).toBeLessThan(2_000);
  await expect(readFile(sessionFile, "utf8")).rejects.toThrow();
}, 10_000);

test("a non-worktree session can select an existing checkout branch", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-checkout-session-test-"));
  const fakeBin = join(tempDir, "bin");
  const repository = join(tempDir, "repository");
  const runtimeCwdFile = join(tempDir, "runtime-cwd");
  const runtimeStartedFile = join(tempDir, "runtime-started");
  await mkdir(fakeBin, { recursive: true });
  await Bun.$`git init -q -b main ${repository}`;
  await Bun.$`git -C ${repository} config user.name test`;
  await Bun.$`git -C ${repository} config user.email test@example.com`;
  await writeFile(join(repository, "README.md"), "base\n");
  await Bun.$`git -C ${repository} add README.md`;
  await Bun.$`git -C ${repository} commit -qm initial`;
  await Bun.$`git -C ${repository} branch feature`;
  const fakePi = join(fakeBin, "pi");
  await writeFile(
    fakePi,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const startedFile = ${JSON.stringify(runtimeStartedFile)};
const fail = await Bun.file(startedFile).exists();
if (!fail) await Bun.write(startedFile, "started");
await Bun.write(${JSON.stringify(runtimeCwdFile)}, process.cwd());
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  if (fail && request.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: false, error: "selected checkout startup failed" }) + "\\n");
    continue;
  }
  let data;
  if (request.type === "get_state") data = { sessionId: "checkout-session", messageCount: 0, isStreaming: false };
  else if (request.type === "get_entries") data = { entries: [], leafId: null };
  else if (request.type === "get_messages") data = { messages: [] };
  else if (request.type === "get_session_stats") data = {};
  process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data }) + "\\n");
}
`,
  );
  await chmod(fakePi, 0o755);
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_WEB_RPC_BIN: fakePi,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository, checkoutBranch: "feature" }),
  });
  expect(response.status).toBe(201);
  const payload = (await response.json()) as {
    session: { id: string; cwd: string; managedWorktree?: unknown };
    worktree?: unknown;
  };
  expect(payload.session.cwd).toBe(repository);
  expect(payload.session.managedWorktree).toBeUndefined();
  expect(payload.worktree).toBeUndefined();
  expect(await realpath((await readFile(runtimeCwdFile, "utf8")).trim())).toBe(
    await realpath(repository),
  );
  expect(
    (await Bun.$`git -C ${repository} branch --show-current`.text()).trim(),
  ).toBe("feature");

  const occupied = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository, checkoutBranch: "main" }),
  });
  expect(occupied.status).toBe(400);
  expect(await occupied.text()).toContain("is active");
  expect(
    (await Bun.$`git -C ${repository} branch --show-current`.text()).trim(),
  ).toBe("feature");

  const deleted = await fetch(
    `${origin}/api/sessions/${encodeURIComponent(payload.session.id)}`,
    { method: "DELETE", headers: { Origin: origin } },
  );
  expect(deleted.status).toBe(200);
  const failed = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository, checkoutBranch: "main" }),
  });
  expect(failed.status).toBe(500);
  expect(await failed.text()).toContain("selected checkout startup failed");
  expect(
    (await Bun.$`git -C ${repository} branch --show-current`.text()).trim(),
  ).toBe("feature");
}, 15_000);

test("managed RPC requests fail within the configured bound when Pi wedges", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-rpc-timeout-test-"));
  const fakeBin = join(tempDir, "bin");
  const project = join(tempDir, "project");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(project, { recursive: true });
  const fakePi = join(fakeBin, "pi");
  await writeFile(fakePi, "#!/bin/sh\nwhile IFS= read -r line; do :; done\n");
  await chmod(fakePi, 0o755);
  const statePath = join(tempDir, "server.json");
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_WEB_RPC_BIN: fakePi,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_WEB_RPC_TIMEOUT_MS: "50",
      PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: `http://127.0.0.1:${port}`,
    },
    body: JSON.stringify({ cwd: project }),
  });
  expect(response.status).toBe(500);
  expect(await response.text()).toContain(
    "RPC command get_state timed out after 50ms",
  );
}, 10_000);

