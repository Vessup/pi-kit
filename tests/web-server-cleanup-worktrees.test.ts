import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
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
  dirname,
  join,
} from "node:path";
import type { WebSession } from "../web/protocol.ts";
import {
  createWebWorktree,
  WORKTREE_SESSION_ENTRY,
} from "../web/server/worktrees.ts";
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

test("sessions deleted from the TUI are removed from the live web catalog", async () => {
  tempDir = await mkdtemp(
    join(tmpdir(), "pi-kit-external-session-delete-test-"),
  );
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const webDir = join(tempDir, "web");
  const statePath = join(webDir, "server.json");
  const queuePath = join(webDir, "queues.json");
  const repository = join(tempDir, "repository");
  await mkdir(repository, { recursive: true });
  await Bun.$`git -C ${repository} init -q`;
  await Bun.$`git -C ${repository} config user.name test`;
  await Bun.$`git -C ${repository} config user.email test@example.com`;
  await writeFile(join(repository, "README.md"), "base\n");
  await Bun.$`git -C ${repository} add README.md`;
  await Bun.$`git -C ${repository} commit -qm initial`;
  const worktree = await createWebWorktree(repository, "tui-delete");
  const sessionId = `tui-delete-${crypto.randomUUID()}`;
  const survivorId = `tui-survivor-${crypto.randomUUID()}`;
  const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
  const survivorFile = join(sessionsDir, `${survivorId}.jsonl`);
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(webDir, { recursive: true });
  await writeFile(
    sessionFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        cwd: worktree.path,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "custom",
        id: "managed-worktree",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: worktree,
      }),
    ].join("\n")}\n`,
  );
  await writeFile(
    survivorFile,
    `${JSON.stringify({ type: "session", version: 3, id: survivorId, cwd: repository, timestamp: new Date().toISOString() })}\n`,
  );
  await writeFile(
    queuePath,
    `${JSON.stringify({ version: 2, queues: { [sessionId]: [{ id: "stale", message: "remove with session" }] } })}\n`,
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
  const initialCatalog = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as { sessions: Array<{ id: string }> };
  expect(
    initialCatalog.sessions.some((session) => session.id === sessionId),
  ).toBe(true);
  expect(
    initialCatalog.sessions.some((session) => session.id === survivorId),
  ).toBe(true);
  const observer = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
  let resolveReady!: () => void;
  let resolveRemoved!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let resolveSnapshotHasSession!: (hasSession: boolean) => void;
  const snapshotHasSession = new Promise<boolean>((resolve) => {
    resolveSnapshotHasSession = resolve;
  });
  const removed = new Promise<void>((resolve) => {
    resolveRemoved = resolve;
  });
  observer.onopen = () =>
    observer.send(JSON.stringify({ type: "client.hello" }));
  observer.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      sessionId?: string;
      sessions?: Array<{ id: string }>;
    };
    if (message.type === "server.snapshot") {
      resolveSnapshotHasSession(
        message.sessions?.some((session) => session.id === sessionId) ?? false,
      );
      observer.send(
        JSON.stringify({ type: "client.subscribe", sessionId: survivorId }),
      );
    }
    if (message.type === "server.history" && message.sessionId === survivorId)
      resolveReady();
    if (
      message.type === "server.session_removed" &&
      message.sessionId === sessionId
    )
      resolveRemoved();
  };
  await ready;
  expect(await snapshotHasSession).toBe(true);

  // Pi's built-in /resume selector deletes the JSONL directly, outside the web API.
  await rm(sessionFile);
  await Promise.race([
    removed,
    Bun.sleep(4_000).then(() => {
      throw new Error("externally deleted session was not removed from Pi web");
    }),
  ]);
  const catalog = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
    (response) => response.json(),
  )) as { sessions: Array<{ id: string }> };
  expect(catalog.sessions.some((session) => session.id === sessionId)).toBe(
    false,
  );
  expect(catalog.sessions.some((session) => session.id === survivorId)).toBe(
    true,
  );
  expect(await Bun.file(queuePath).json()).toEqual({ version: 2, queues: {} });
  await expect(
    readFile(join(worktree.path, "README.md"), "utf8"),
  ).rejects.toThrow();
  expect(
    (await Bun.$`git -C ${repository} branch --list tui-delete`.text()).trim(),
  ).toBe("");
  observer.close();
}, 10_000);

test("transient session-file access errors do not reconcile as deletion", async () => {
  if (
    process.platform === "win32" ||
    (typeof process.getuid === "function" && process.getuid() === 0)
  )
    return;
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-session-access-error-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const webDir = join(tempDir, "web");
  const statePath = join(webDir, "server.json");
  const queuePath = join(webDir, "queues.json");
  const sessionId = `access-error-${crypto.randomUUID()}`;
  const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(webDir, { recursive: true });
  await writeFile(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: tempDir, timestamp: new Date().toISOString() })}\n`,
  );
  await writeFile(
    queuePath,
    `${JSON.stringify({ version: 2, queues: { [sessionId]: [{ id: "retained", message: "keep during access error" }] } })}\n`,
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
  const initial = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
    (response) => response.json(),
  )) as { sessions: Array<{ id: string }> };
  expect(initial.sessions.some((session) => session.id === sessionId)).toBe(
    true,
  );

  await chmod(sessionsDir, 0o000);
  try {
    await Bun.sleep(1_500);
  } finally {
    await chmod(sessionsDir, 0o700);
  }
  const afterError = (await fetch(`http://127.0.0.1:${port}/api/sessions`).then(
    (response) => response.json(),
  )) as { sessions: Array<{ id: string }> };
  expect(afterError.sessions.some((session) => session.id === sessionId)).toBe(
    true,
  );
  expect(await Bun.file(queuePath).json()).toEqual({
    version: 2,
    queues: {
      [sessionId]: [{ id: "retained", message: "keep during access error" }],
    },
  });
}, 10_000);

test("saved-session metadata refresh clears hydrated ownership and skips malformed markers", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-worktree-marker-clear-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const statePath = join(tempDir, "web", "server.json");
  const clearedSessionId = `marker-clear-${crypto.randomUUID()}`;
  const malformedSessionId = `marker-malformed-${crypto.randomUUID()}`;
  const managedWorktree = {
    path: join(tempDir, "worktree"),
    repoRoot: tempDir,
    name: "worktree",
    branch: "feature",
    branchCreated: true,
  };
  await mkdir(sessionsDir, { recursive: true });
  const clearedSessionFile = join(sessionsDir, `${clearedSessionId}.jsonl`);
  await writeFile(
    clearedSessionFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: clearedSessionId,
        cwd: tempDir,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "custom",
        id: "owned",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: managedWorktree,
      }),
    ].join("\n")}\n`,
  );
  await writeFile(
    join(sessionsDir, `${malformedSessionId}.jsonl`),
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: malformedSessionId,
        cwd: tempDir,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "custom",
        id: "owned",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: managedWorktree,
      }),
      JSON.stringify({
        type: "custom",
        id: "malformed",
        parentId: "owned",
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: { managed: true },
      }),
    ].join("\n")}\n`,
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
  const initialCatalog = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as {
    sessions: Array<{ id: string; managedWorktree?: unknown }>;
  };
  expect(
    initialCatalog.sessions.find((session) => session.id === clearedSessionId)
      ?.managedWorktree,
  ).toEqual(managedWorktree);
  expect(
    initialCatalog.sessions.find((session) => session.id === malformedSessionId)
      ?.managedWorktree,
  ).toEqual(managedWorktree);

  const messageLine = JSON.stringify({
    type: "message",
    id: "latest",
    parentId: "owned",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "incremental metadata" },
  });
  const splitAt = Math.floor(messageLine.length / 2);
  await appendFile(clearedSessionFile, messageLine.slice(0, splitAt));
  const partialCatalog = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as {
    sessions: Array<{ id: string; messageCount?: number; preview?: string }>;
  };
  const partial = partialCatalog.sessions.find(
    (session) => session.id === clearedSessionId,
  );
  expect(partial?.messageCount).toBe(0);
  expect(partial?.preview).toBeUndefined();
  await appendFile(
    clearedSessionFile,
    `${[
      messageLine.slice(splitAt),
      JSON.stringify({
        type: "custom",
        id: "cleared",
        parentId: "latest",
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: { ...managedWorktree, managed: false },
      }),
    ].join("\n")}\n`,
  );
  const refreshedCatalog = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as {
    sessions: Array<{
      id: string;
      managedWorktree?: unknown;
      messageCount?: number;
      preview?: string;
    }>;
  };
  const refreshed = refreshedCatalog.sessions.find(
    (session) => session.id === clearedSessionId,
  );
  expect(refreshed?.managedWorktree).toBeUndefined();
  expect(refreshed?.messageCount).toBe(1);
  expect(refreshed?.preview).toBe("incremental metadata");
}, 10_000);

test("failed durable queue deletion leaves the session file and record retryable", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-delete-transaction-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const statePath = join(tempDir, "web", "server.json");
  const queuePath = join(tempDir, "web", "queues.json");
  const project = join(tempDir, "project");
  const sessionId = `delete-${crypto.randomUUID()}`;
  const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(join(tempDir, "web"), { recursive: true });
  await writeFile(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: project, timestamp: new Date().toISOString() })}\n`,
  );
  await writeFile(
    queuePath,
    JSON.stringify({
      version: 2,
      queues: { [sessionId]: [{ id: "retained", message: "do not lose" }] },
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
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  await fetch(`http://127.0.0.1:${port}/api/sessions`);
  await rm(queuePath, { force: true });
  await mkdir(queuePath);

  const failed = await fetch(
    `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      headers: { Origin: `http://127.0.0.1:${port}` },
    },
  );
  expect(failed.status).toBe(400);
  expect(await readFile(sessionFile, "utf8")).toContain(sessionId);
  const afterFailure = (await fetch(
    `http://127.0.0.1:${port}/api/sessions`,
  ).then((response) => response.json())) as { sessions: WebSession[] };
  expect(afterFailure.sessions.some((item) => item.id === sessionId)).toBe(
    true,
  );

  await rm(queuePath, { recursive: true, force: true });
  const retried = await fetch(
    `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      headers: { Origin: `http://127.0.0.1:${port}` },
    },
  );
  expect(retried.status).toBe(200);
  await expect(readFile(sessionFile, "utf8")).rejects.toThrow();
}, 10_000);

test("deleting a saved managed-worktree session removes its checkout and branch", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-delete-worktree-test-"));
  const repository = join(tempDir, "repository");
  const agentDir = join(tempDir, "pi-agent");
  const sessionDirectory = join(agentDir, "sessions", "worktree");
  await mkdir(repository, { recursive: true });
  await mkdir(sessionDirectory, { recursive: true });
  await Bun.$`git -C ${repository} init -q`;
  await Bun.$`git -C ${repository} config user.name test`;
  await Bun.$`git -C ${repository} config user.email test@example.com`;
  await writeFile(join(repository, "README.md"), "base\n");
  await Bun.$`git -C ${repository} add README.md`;
  await Bun.$`git -C ${repository} commit -qm initial`;
  const worktree = await createWebWorktree(repository, "delete-with-session");
  const sessionId = `worktree-${crypto.randomUUID()}`;
  const sessionFile = join(sessionDirectory, `${sessionId}.jsonl`);
  await writeFile(
    sessionFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        cwd: worktree.path,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "custom",
        id: "managed-worktree",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: worktree,
      }),
    ].join("\n")}\n`,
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
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(
    `${origin}/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      headers: { Origin: origin },
    },
  );
  expect(response.status).toBe(200);
  await expect(readFile(sessionFile, "utf8")).rejects.toThrow();
  const cleanupDeadline = Date.now() + 3_000;
  let cleanupBranch = "delete-with-session";
  while (Date.now() < cleanupDeadline) {
    cleanupBranch = (
      await Bun.$`git -C ${repository} branch --list delete-with-session`.text()
    ).trim();
    if (
      !(await Bun.file(join(worktree.path, "README.md")).exists()) &&
      !cleanupBranch
    )
      break;
    await Bun.sleep(25);
  }
  await expect(
    readFile(join(worktree.path, "README.md"), "utf8"),
  ).rejects.toThrow();
  expect(cleanupBranch).toBe("");
}, 10_000);

test("worktree cleanup failure does not turn a completed session deletion into an error", async () => {
  tempDir = await mkdtemp(
    join(tmpdir(), "pi-kit-delete-worktree-warning-test-"),
  );
  const repository = join(tempDir, "repository");
  const agentDir = join(tempDir, "pi-agent");
  const sessionDirectory = join(agentDir, "sessions", "worktree");
  await mkdir(repository, { recursive: true });
  await mkdir(sessionDirectory, { recursive: true });
  await Bun.$`git -C ${repository} init -q`;
  const doomedId = `doomed-${crypto.randomUUID()}`;
  const survivorId = `survivor-${crypto.randomUUID()}`;
  const doomedFile = join(sessionDirectory, `${doomedId}.jsonl`);
  const survivorFile = join(sessionDirectory, `${survivorId}.jsonl`);
  const invalidWorktree = {
    path: join(repository, ".pi", "worktrees", "missing"),
    repoRoot: repository,
    branch: "missing",
  };
  await writeFile(
    doomedFile,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: doomedId,
        cwd: invalidWorktree.path,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "custom",
        id: "managed-worktree",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: WORKTREE_SESSION_ENTRY,
        data: invalidWorktree,
      }),
    ].join("\n")}\n`,
  );
  await writeFile(
    survivorFile,
    `${JSON.stringify({ type: "session", version: 3, id: survivorId, cwd: repository, timestamp: new Date().toISOString() })}\n`,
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
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const origin = `http://127.0.0.1:${port}`;
  const observer = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
  let resolveReady!: () => void;
  let resolveRemoved!: (sessionId: string) => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const removed = new Promise<string>((resolve) => {
    resolveRemoved = resolve;
  });
  observer.onopen = () =>
    observer.send(JSON.stringify({ type: "client.hello" }));
  observer.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      sessionId?: string;
    };
    if (message.type === "server.snapshot")
      observer.send(
        JSON.stringify({ type: "client.subscribe", sessionId: survivorId }),
      );
    if (message.type === "server.history" && message.sessionId === survivorId)
      resolveReady();
    if (message.type === "server.session_removed" && message.sessionId)
      resolveRemoved(message.sessionId);
  };
  await ready;
  const response = await fetch(
    `${origin}/api/sessions/${encodeURIComponent(doomedId)}`,
    {
      method: "DELETE",
      headers: { Origin: origin },
    },
  );
  expect(response.status).toBe(200);
  expect(await removed).toBe(doomedId);
  await expect(readFile(doomedFile, "utf8")).rejects.toThrow();
  observer.close();
}, 10_000);

test("daemon restart completes a staged managed worktree source deletion", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-worktree-delete-recovery-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsRoot = join(agentDir, "sessions");
  const webDir = join(tempDir, "web");
  const statePath = join(webDir, "server.json");
  const sourceId = `source-${crypto.randomUUID()}`;
  const replacementId = `replacement-${crypto.randomUUID()}`;
  const sourceFile = join(sessionsRoot, "source", `${sourceId}.jsonl`);
  const tombstone = `${sourceFile}.replaced-${crypto.randomUUID()}.tmp`;
  const replacementFile = join(
    sessionsRoot,
    "replacement",
    `${replacementId}.jsonl`,
  );
  const uncommittedSourceId = `uncommitted-${crypto.randomUUID()}`;
  const uncommittedSourceFile = join(
    sessionsRoot,
    "uncommitted",
    `${uncommittedSourceId}.jsonl`,
  );
  const uncommittedTombstone = `${uncommittedSourceFile}.replaced-${crypto.randomUUID()}.tmp`;
  await mkdir(dirname(sourceFile), { recursive: true });
  await mkdir(dirname(uncommittedSourceFile), { recursive: true });
  await mkdir(dirname(replacementFile), { recursive: true });
  await mkdir(webDir, { recursive: true });
  await writeFile(
    tombstone,
    `${JSON.stringify({ type: "session", version: 3, id: sourceId, timestamp: new Date().toISOString(), cwd: tempDir })}\n`,
  );
  await writeFile(
    uncommittedTombstone,
    `${JSON.stringify({ type: "session", version: 3, id: uncommittedSourceId, timestamp: new Date().toISOString(), cwd: tempDir })}\n`,
  );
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
    join(webDir, "managed-sessions.json"),
    `${JSON.stringify({ version: 1, files: [sourceFile, uncommittedSourceFile] })}\n`,
  );
  await writeFile(
    join(webDir, "queues.json"),
    `${JSON.stringify({ version: 2, queues: { [sourceId]: [{ id: "queued", message: "preserve queue" }] } })}\n`,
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
  await waitForState(statePath, child);
  expect(await Bun.file(tombstone).exists()).toBe(false);
  expect(await Bun.file(sourceFile).exists()).toBe(false);
  expect(await Bun.file(uncommittedTombstone).exists()).toBe(false);
  expect(await Bun.file(uncommittedSourceFile).exists()).toBe(true);
  const managed = (await Bun.file(
    join(webDir, "managed-sessions.json"),
  ).json()) as { version: number; files: string[] };
  expect(managed.version).toBe(1);
  expect([...managed.files].sort()).toEqual(
    [
      await realpath(uncommittedSourceFile),
      await realpath(replacementFile),
    ].sort(),
  );
  expect(await Bun.file(join(webDir, "queues.json")).json()).toEqual({
    version: 2,
    queues: { [replacementId]: [{ id: "queued", message: "preserve queue" }] },
  });
}, 10_000);

test("managed startup failure retains an initialized worktree and setup output", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-worktree-startup-test-"));
  const repository = join(tempDir, "repository");
  const fakeBin = join(tempDir, "bin");
  const agentDir = join(tempDir, "pi-agent");
  await mkdir(repository, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await Bun.$`git -C ${repository} init -q`;
  await Bun.$`git -C ${repository} config user.name test`;
  await Bun.$`git -C ${repository} config user.email test@example.com`;
  await writeFile(join(repository, "README.md"), "base\n");
  await Bun.$`git -C ${repository} add README.md`;
  await Bun.$`git -C ${repository} commit -qm initial`;
  await mkdir(join(repository, ".pi", "worktrees"), { recursive: true });
  await writeFile(
    join(repository, ".pi", "worktrees", "setup.sh"),
    "#!/bin/sh\nprintf 'generated by setup' > setup-generated.txt\n",
  );
  const fakePi = join(fakeBin, "pi");
  const piStartedMarker = join(tempDir, "base-pi-started");
  await writeFile(
    fakePi,
    `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const marker = ${JSON.stringify(piStartedMarker)};
const fail = existsSync(marker);
if (!fail) writeFileSync(marker, "started");
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  if (fail && request.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: false, error: "worktree startup failed" }) + "\\n");
    continue;
  }
  let data;
  if (request.type === "get_state") data = { sessionId: "base-session", messageCount: 0, isStreaming: false };
  else if (request.type === "get_entries") data = { entries: [], leafId: null };
  else if (request.type === "get_session_stats") data = {};
  process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data }) + "\\n");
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
  const origin = `http://127.0.0.1:${port}`;
  const baseResponse = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository }),
  });
  expect(baseResponse.status).toBe(201);
  expect(await readFile(piStartedMarker, "utf8")).toBe("started");
  const failed = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository, worktreeName: "startup-fails" }),
  });
  expect(failed.status).toBe(500);
  const worktree = join(repository, ".pi", "worktrees", "startup-fails");
  expect(await failed.text()).toContain("initialized worktree retained at ");
  expect(await readFile(join(worktree, "setup-generated.txt"), "utf8")).toBe(
    "generated by setup",
  );
  expect(
    (
      await Bun.$`git -C ${repository} branch --list startup-fails`.text()
    ).trim(),
  ).toContain("startup-fails");
}, 15_000);

test("entered checkout startup failure cleans up the stale initial session", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-worktree-entered-fail-test-"));
  const repository = join(tempDir, "repository");
  const fakeBin = join(tempDir, "bin");
  const agentDir = join(tempDir, "pi-agent");
  await mkdir(repository, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await Bun.$`git -C ${repository} init -q -b main`;
  await Bun.$`git -C ${repository} config user.name test`;
  await Bun.$`git -C ${repository} config user.email test@example.com`;
  await writeFile(join(repository, "README.md"), "base\n");
  await Bun.$`git -C ${repository} add README.md`;
  await Bun.$`git -C ${repository} commit -qm initial`;
  const fakePi = join(fakeBin, "pi");
  const piStartedMarker = join(tempDir, "base-pi-started");
  await writeFile(
    fakePi,
    `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const marker = ${JSON.stringify(piStartedMarker)};
const fail = existsSync(marker);
if (!fail) writeFileSync(marker, "started");
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  if (fail && request.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: false, error: "worktree startup failed" }) + "\\n");
    continue;
  }
  let data;
  if (request.type === "get_state") data = { sessionId: "base-session", messageCount: 0, isStreaming: false };
  else if (request.type === "get_entries") data = { entries: [], leafId: null };
  else if (request.type === "get_session_stats") data = {};
  process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data }) + "\\n");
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
  const origin = `http://127.0.0.1:${port}`;
  const baseResponse = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ cwd: repository }),
  });
  expect(baseResponse.status).toBe(201);
  const base = (await baseResponse.json()) as { session: { id: string } };
  expect(await readFile(piStartedMarker, "utf8")).toBe("started");
  // main is already checked out in the primary checkout, so this enters it.
  const failed = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({
      cwd: repository,
      worktreeName: "entered",
      worktreeBranch: "main",
    }),
  });
  expect(failed.status).toBe(500);
  const body = await failed.text();
  expect(body).toContain("worktree startup failed");
  expect(body).not.toContain("retained at");
  expect(existsSync(join(repository, ".pi", "worktrees"))).toBe(false);
  const listed = await fetch(`${origin}/api/sessions`, {
    headers: { Origin: origin },
  });
  const payload = (await listed.json()) as {
    sessions: Array<{ id: string }>;
  };
  // The stale initial session for the failed entry is cleaned up; only the
  // base session survives.
  expect(payload.sessions.map((session) => session.id)).toEqual([
    base.session.id,
  ]);
}, 15_000);

