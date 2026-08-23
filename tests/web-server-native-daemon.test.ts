import { afterEach, expect, test } from "bun:test";
import {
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
import type { ServerStateFile } from "../web/protocol.ts";
import {
  sessionCommand,
  waitForMirroredSession,
  waitForSemanticHistory,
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

test("browser sessions stay managed and idle across daemon restarts", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-semantic-test-"));
  const statePath = join(tempDir, "server.json");
  const agentDir = join(tempDir, "pi-agent");
  const cwd = join(tempDir, "project");
  await Bun.write(join(cwd, ".keep"), "");
  const startServer = () =>
    Bun.spawn({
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
  child = startServer();
  let { port } = await waitForState(statePath, child);
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: `http://127.0.0.1:${port}`,
    },
    body: JSON.stringify({ cwd, name: "semantic-test" }),
  });
  const responseText = await response.text();
  if (response.status !== 201)
    throw new Error(
      `Session creation failed with ${response.status}: ${responseText}`,
    );
  const payload = JSON.parse(responseText) as {
    session: { id: string; file?: string; source: string };
  };
  expect(payload.session.source).toBe("web");
  expect(payload.session.file).toBeString();
  const sessionFile = payload.session.file;
  if (!sessionFile) throw new Error("payload.session.file not set");
  expect(await Bun.file(join(tempDir, "managed-sessions.json")).json()).toEqual(
    { version: 1, files: [await realpath(sessionFile)] },
  );
  const socketUrl = `ws://127.0.0.1:${port}/ws/client`;
  const semanticHistory = await waitForSemanticHistory(
    socketUrl,
    payload.session.id,
  );
  expect(Array.isArray(semanticHistory)).toBe(true);
  await writeFile(
    sessionFile,
    `${JSON.stringify({ id: crypto.randomUUID(), type: "message", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", timestamp: Date.now(), content: [{ type: "text", text: "persist me" }] } })}\n`,
    { flag: "a" },
  );

  child.kill("SIGTERM");
  await child.exited;
  child = startServer();
  ({ port } = await waitForState(statePath, child));
  let restored: { id: string; source: string; status: string } | undefined;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const catalog = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
      (result) => result.json(),
    )) as { sessions: Array<{ id: string; source: string; status: string }> };
    restored = catalog.sessions.find(
      (session) => session.id === payload.session.id,
    );
    if (restored?.source === "web" && restored.status === "idle") break;
    await Bun.sleep(50);
  }
  expect(restored).toEqual(
    expect.objectContaining({
      id: payload.session.id,
      source: "web",
      status: "idle",
    }),
  );

  const deleted = await fetch(
    `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(payload.session.id)}`,
    {
      method: "DELETE",
      headers: { Origin: `http://127.0.0.1:${port}` },
    },
  );
  expect(deleted.status).toBe(200);
  expect(await Bun.file(join(tempDir, "managed-sessions.json")).json()).toEqual(
    { version: 1, files: [] },
  );
}, 20_000);

test("native Pi sessions expose semantic history without replacing their physical TUI", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-semantic-native-test-"));
  const agentDir = join(tempDir, "pi-agent");
  await mkdir(join(agentDir, "prompts"), { recursive: true });
  await writeFile(
    join(agentDir, "prompts", "address-pr.md"),
    "---\ndescription: Get PR ready to merge\n---\nAddress the pull request.\n",
  );
  const statePath = join(agentDir, "web", "server.json");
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
  const terminal = new Bun.Terminal({ cols: 90, rows: 28, data() {} });
  const pi = Bun.spawn({
    cmd: [
      "pi",
      "-ne",
      "-e",
      join(process.cwd(), "extensions", "session-footer.ts"),
      "-e",
      join(process.cwd(), "extensions", "web-sessions.ts"),
      "--approve",
      "--no-session",
    ],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_WEB_PORT: String(port),
      PI_WEB_STATE_FILE: statePath,
      PI_WEB_MANAGED: "0",
    },
    terminal,
  });
  try {
    const sessionId = await waitForMirroredSession(port);
    const socketUrl = `ws://127.0.0.1:${port}/ws/client`;
    const entries = await waitForSemanticHistory(socketUrl, sessionId);
    expect(Array.isArray(entries)).toBe(true);
    const commandData = (await sessionCommand(socketUrl, sessionId, {
      type: "get_commands",
    })) as { commands: Array<{ name: string; source: string }> };
    expect(commandData.commands).toContainEqual(
      expect.objectContaining({ name: "address-pr", source: "prompt" }),
    );
  } finally {
    terminal.write("\u0004");
    await Promise.race([pi.exited, Bun.sleep(2_000)]);
    if (pi.exitCode === null) pi.kill("SIGTERM");
    terminal.close();
  }
}, 15_000);

test("a second daemon defers to the running daemon instead of stealing discovery", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-web-defer-test-"));
  const statePath = join(tempDir, "server.json");
  const serverEnv = () => ({
    ...process.env,
    PI_WEB_PORT: "0",
    PI_WEB_ROOT: process.cwd(),
    PI_WEB_STATE_FILE: statePath,
    PI_CODING_AGENT_DIR: join(tempDir, "pi-agent"),
  });
  const startServer = () =>
    Bun.spawn({
      cmd: ["bun", "run", "web/server/index.ts"],
      cwd: process.cwd(),
      env: serverEnv(),
      stdout: "ignore",
      stderr: "ignore",
    });
  child = startServer();
  const first = await waitForState(statePath, child);
  const health = (await (
    await fetch(`http://127.0.0.1:${first.port}/api/health`)
  ).json()) as { assets?: boolean; root?: string; pid?: number };
  expect(health.assets).toBe(true);
  expect(health.root).toBe(process.cwd());
  expect(health.pid).toBe(first.pid);

  const second = startServer();
  const outcome = await Promise.race([
    second.exited.then((code) => code),
    Bun.sleep(15_000).then(() => "timeout" as const),
  ]);
  if (outcome === "timeout") {
    second.kill("SIGKILL");
    throw new Error("second daemon did not defer to the running daemon");
  }
  expect(outcome).toBe(0);
  const after = await waitForState(statePath, child);
  expect(after.pid).toBe(first.pid);
  expect(after.port).toBe(first.port);
  const stillHealthy = await fetch(`http://127.0.0.1:${first.port}/api/health`);
  expect(stillHealthy.ok).toBe(true);
}, 30_000);

test("a daemon whose checkout disappeared is replaced by the next spawn", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-web-evict-test-"));
  const statePath = join(tempDir, "server.json");
  const agentDir = join(tempDir, "pi-agent");
  const vanishingRoot = join(tempDir, "vanishing-checkout");
  await mkdir(vanishingRoot, { recursive: true });
  const serverEnv = (root: string) => ({
    ...process.env,
    PI_WEB_PORT: "0",
    PI_WEB_ROOT: root,
    PI_WEB_STATE_FILE: statePath,
    PI_CODING_AGENT_DIR: agentDir,
  });
  const startServer = (root: string) =>
    Bun.spawn({
      cmd: ["bun", "run", "web/server/index.ts"],
      cwd: process.cwd(),
      env: serverEnv(root),
      stdout: "ignore",
      stderr: "ignore",
    });
  child = startServer(vanishingRoot);
  const doomed = await waitForState(statePath, child);
  const doomedHealth = (await (
    await fetch(`http://127.0.0.1:${doomed.port}/api/health`)
  ).json()) as { assets?: boolean; root?: string };
  expect(doomedHealth.assets).toBe(false);
  expect(doomedHealth.root).toBe(vanishingRoot);
  const shell = await fetch(`http://127.0.0.1:${doomed.port}/`);
  expect(shell.status).toBe(404);

  await rm(vanishingRoot, { recursive: true, force: true });
  // Keep an explicit handle on the doomed daemon: if eviction does not
  // happen, afterEach must still reap it instead of leaking the process.
  evictedDaemon = child;
  const replacement = startServer(process.cwd());
  child = replacement;
  let successor: ServerStateFile | undefined;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const state = JSON.parse(
        await readFile(statePath, "utf8"),
      ) as ServerStateFile;
      // The evicted daemon deletes the shared state file on exit; the
      // replacement rewrites it once serving, so ENOENT is an expected window.
      if (state.pid !== doomed.pid) {
        successor = state;
        break;
      }
    } catch {
      // State file is between deletion and rewrite.
    }
    await Bun.sleep(50);
  }
  if (!successor) throw new Error("replacement daemon never took over");
  const successorPort = successor.port;
  const successorPid = successor.pid;
  const successorHealth = await (async () => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${successorPort}/api/health`,
        );
        const payload = (await response.json()) as {
          assets?: boolean;
          pid?: number;
        };
        if (payload.assets === true) return payload;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) throw new Error("successor never served");
      await Bun.sleep(50);
    }
  })();
  expect(successorHealth.pid).toBe(successorPid);
  const restoredShell = await fetch(`http://127.0.0.1:${successorPort}/`);
  expect(restoredShell.status).toBe(200);
  expect(await restoredShell.text()).toContain('<div id="root"></div>');
  let doomedStillAlive = true;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(doomed.pid, 0);
      await Bun.sleep(100);
    } catch {
      doomedStillAlive = false;
      break;
    }
  }
  expect(doomedStillAlive).toBe(false);
}, 60_000);
