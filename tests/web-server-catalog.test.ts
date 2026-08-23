import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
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

test("isolated daemon state cannot overwrite the canonical Tailscale route", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-isolated-daemon-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const statePath = join(tempDir, "isolated", "server.json");
  const fakeBin = join(tempDir, "bin");
  const calls = join(tempDir, "tailscale-calls.log");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      web: {
        tailscale: {
          enabled: true,
          httpsPort: 443,
          serviceName: "pi-web",
        },
      },
    }),
  );
  const fakeTailscale = join(fakeBin, "tailscale");
  await writeFile(
    fakeTailscale,
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\nexit 1\n`,
  );
  await chmod(fakeTailscale, 0o755);
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const state = await waitForState(statePath, child);
  expect(state.tailscale).toMatchObject({
    enabled: true,
    published: false,
  });
  expect(state.tailscale?.error).toContain("canonical Pi web daemon");
  expect(await Bun.file(calls).exists()).toBe(false);
});

test("TUI metadata changes update every connected web catalog", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-live-tui-metadata-test-"));
  const agentDir = join(tempDir, "pi-agent");
  const sessionsDir = join(agentDir, "sessions", "project");
  const statePath = join(tempDir, "web", "server.json");
  const fakeBin = join(tempDir, "bin");
  const prMetadataFile = join(tempDir, "pr.json");
  const selectedId = `selected-${crypto.randomUUID()}`;
  const tuiId = `tui-${crypto.randomUUID()}`;
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(sessionsDir, `${selectedId}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id: selectedId, cwd: tempDir, timestamp: new Date().toISOString() })}\n`,
  );
  await writeFile(
    prMetadataFile,
    JSON.stringify({
      number: 1,
      url: "https://github.com/Vessup/pi-kit/pull/1",
    }),
  );
  const fakeGh = join(fakeBin, "gh");
  await writeFile(fakeGh, `#!/bin/sh\ncat ${JSON.stringify(prMetadataFile)}\n`);
  await chmod(fakeGh, 0o755);
  child = Bun.spawn({
    cmd: ["bun", "run", "web/server/index.ts"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_WEB_PORT: "0",
      PI_WEB_ROOT: process.cwd(),
      PI_WEB_STATE_FILE: statePath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const { port } = await waitForState(statePath, child);
  const client = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  const agentOpened = new Promise<void>((resolve, reject) => {
    agent.onopen = () => resolve();
    agent.onerror = () => reject(new Error("TUI metadata agent socket failed"));
  });
  const tuiSession = {
    id: tuiId,
    cwd: tempDir,
    name: "Before rename",
    status: "idle" as const,
    source: "tui" as const,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messageCount: 0,
    pullRequest: { number: 1, url: "https://github.com/Vessup/pi-kit/pull/1" },
  };
  let resolveSnapshot!: () => void;
  let resolveSubscribed!: () => void;
  let resolveRegistered!: () => void;
  let resolveRenamed!: () => void;
  let resolveBranch!: () => void;
  let resolvePullRequest!: () => void;
  let resolveCompletedPullRequest!: () => void;
  let resolveWorking!: () => void;
  let resolveIdle!: () => void;
  let resolvePreview!: () => void;
  let resolveCompactionStarted!: () => void;
  let resolveCompactionEnded!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    resolveSnapshot = resolve;
  });
  const subscribed = new Promise<void>((resolve) => {
    resolveSubscribed = resolve;
  });
  const registered = new Promise<void>((resolve) => {
    resolveRegistered = resolve;
  });
  const renamed = new Promise<void>((resolve) => {
    resolveRenamed = resolve;
  });
  const branchUpdated = new Promise<void>((resolve) => {
    resolveBranch = resolve;
  });
  const pullRequestUpdated = new Promise<void>((resolve) => {
    resolvePullRequest = resolve;
  });
  const completedPullRequestUpdated = new Promise<void>((resolve) => {
    resolveCompletedPullRequest = resolve;
  });
  const working = new Promise<void>((resolve) => {
    resolveWorking = resolve;
  });
  const idle = new Promise<void>((resolve) => {
    resolveIdle = resolve;
  });
  const previewUpdated = new Promise<void>((resolve) => {
    resolvePreview = resolve;
  });
  const compactionStarted = new Promise<void>((resolve) => {
    resolveCompactionStarted = resolve;
  });
  const compactionEnded = new Promise<void>((resolve) => {
    resolveCompactionEnded = resolve;
  });
  let observedWorking = false;
  let observedCompaction = false;
  let timeout!: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      client.close();
      agent.close();
      reject(new Error("TUI metadata did not propagate to the web catalog"));
    }, 5_000);
  });
  client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
  client.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      sessionId?: string;
      session?: {
        id?: string;
        name?: string;
        branch?: string;
        status?: string;
        preview?: string;
        pullRequest?: { number?: number };
        compaction?: { reason?: string };
      };
    };
    if (message.type === "server.snapshot") resolveSnapshot();
    if (message.type === "server.history" && message.sessionId === selectedId)
      resolveSubscribed();
    if (message.type !== "server.session" || message.session?.id !== tuiId)
      return;
    if (message.session.name === "Before rename") resolveRegistered();
    if (message.session.name === "Renamed in TUI") resolveRenamed();
    if (message.session.branch === "feature/live-metadata") resolveBranch();
    if (message.session.pullRequest?.number === 3) resolvePullRequest();
    if (message.session.pullRequest?.number === 4)
      resolveCompletedPullRequest();
    if (message.session.status === "working" && !message.session.compaction) {
      observedWorking = true;
      resolveWorking();
    }
    if (
      observedWorking &&
      message.session.status === "idle" &&
      !message.session.compaction
    )
      resolveIdle();
    if (
      message.session.name === "Preview barrier" &&
      message.session.preview === "Latest assistant preview"
    )
      resolvePreview();
    if (
      message.session.status === "working" &&
      message.session.compaction?.reason === "overflow"
    ) {
      observedCompaction = true;
      resolveCompactionStarted();
    }
    if (
      observedCompaction &&
      message.session.status === "idle" &&
      !message.session.compaction
    )
      resolveCompactionEnded();
  };
  try {
    await Promise.race([snapshot, timedOut]);
    await Promise.race([agentOpened, timedOut]);
    // Register before subscribing. Catalog sockets must not miss sessions created
    // in the gap between their snapshot and selected-session subscription.
    agent.send(
      JSON.stringify({ type: "agent.hello", session: tuiSession, entries: [] }),
    );
    await Promise.race([registered, timedOut]);
    client.send(
      JSON.stringify({ type: "client.subscribe", sessionId: selectedId }),
    );
    await Promise.race([subscribed, timedOut]);
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: { type: "session_info_changed", name: "Renamed in TUI" },
      }),
    );
    await Promise.race([renamed, timedOut]);
    await writeFile(
      prMetadataFile,
      JSON.stringify({
        number: 3,
        url: "https://github.com/Vessup/pi-kit/pull/3",
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.update",
        session: {
          ...tuiSession,
          name: "Renamed in TUI",
          branch: "feature/live-metadata",
          updatedAt: Date.now(),
        },
      }),
    );
    await Promise.race([branchUpdated, timedOut]);
    await Promise.race([pullRequestUpdated, timedOut]);
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: { type: "agent_start" },
      }),
    );
    await Promise.race([working, timedOut]);
    await writeFile(
      prMetadataFile,
      JSON.stringify({
        number: 4,
        url: "https://github.com/Vessup/pi-kit/pull/4",
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: { type: "agent_end" },
      }),
    );
    await Promise.race([idle, timedOut]);
    await Promise.race([completedPullRequestUpdated, timedOut]);
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: {
          type: "message_end",
          message: { role: "assistant", content: "Latest assistant preview" },
        },
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.update",
        session: {
          ...tuiSession,
          name: "Renamed in TUI",
          branch: "feature/live-metadata",
          preview: "Stale first preview",
          updatedAt: Date.now(),
        },
      }),
    );
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: { type: "session_info_changed", name: "Preview barrier" },
      }),
    );
    await Promise.race([previewUpdated, timedOut]);
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: {
          type: "compaction_start",
          reason: "overflow",
          startedAt: Date.now(),
        },
      }),
    );
    await Promise.race([compactionStarted, timedOut]);
    agent.send(
      JSON.stringify({
        type: "agent.event",
        sessionId: tuiId,
        event: { type: "compaction_end", aborted: false, willRetry: false },
      }),
    );
    await Promise.race([compactionEnded, timedOut]);
  } finally {
    clearTimeout(timeout);
    client.close();
    agent.close();
  }
}, 10_000);

test("managed sessions are published only after their runtime identity is final", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-final-managed-id-test-"));
  const fakeBin = join(tempDir, "bin");
  const project = join(tempDir, "project");
  const agentDir = join(tempDir, "pi-agent");
  const statePath = join(tempDir, "web", "server.json");
  const finalId = `final-${crypto.randomUUID()}`;
  const startupStartedFile = join(tempDir, "startup-started");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(project, { recursive: true });
  const fakePi = join(fakeBin, "pi");
  await writeFile(
    fakePi,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const finalId = ${JSON.stringify(finalId)};
const startupStartedFile = ${JSON.stringify(startupStartedFile)};
let sessionFile;
let startupDelayed = false;
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  let data;
  if (request.type === "get_state") {
    if (!startupDelayed) {
      startupDelayed = true;
      await Bun.write(startupStartedFile, "started");
      await Bun.sleep(200);
    }
    data = { sessionId: finalId, sessionFile, messageCount: 0, isStreaming: false };
  } else if (request.type === "switch_session") {
    sessionFile = request.sessionPath;
  } else if (request.type === "get_entries") data = { entries: [], leafId: null };
  else if (request.type === "get_messages") data = { messages: [] };
  else if (request.type === "get_session_stats") data = {};
  process.stdout.write(JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data }) + "\\n");
}
`,
  );
  await chmod(fakePi, 0o755);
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
  const client = browserSocket(`ws://127.0.0.1:${port}/ws/client`);
  const publishedIds: string[] = [];
  let resolveSnapshot!: () => void;
  let resolveFinal!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    resolveSnapshot = resolve;
  });
  const finalPublished = new Promise<void>((resolve) => {
    resolveFinal = resolve;
  });
  client.onopen = () => client.send(JSON.stringify({ type: "client.hello" }));
  client.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      session?: { id?: string; source?: string };
    };
    if (message.type === "server.snapshot") resolveSnapshot();
    if (message.type === "server.session" && message.session?.id) {
      publishedIds.push(message.session.id);
      if (message.session.id === finalId) resolveFinal();
    }
  };
  try {
    await Promise.race([
      snapshot,
      Bun.sleep(2_000).then(() => {
        throw new Error("managed identity observer did not receive a snapshot");
      }),
    ]);
    const creation = fetch(`http://127.0.0.1:${port}/api/sessions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ cwd: project }),
    });
    const startupDeadline = Date.now() + 2_000;
    let startupObserved = false;
    while (Date.now() < startupDeadline) {
      try {
        if ((await readFile(startupStartedFile, "utf8")) === "started") {
          startupObserved = true;
          break;
        }
      } catch {
        // The fake runtime has not received its first startup request yet.
      }
      await Bun.sleep(10);
    }
    expect(startupObserved).toBe(true);
    const provisionalCatalog = (await fetch(
      `http://127.0.0.1:${port}/api/sessions`,
    ).then((result) => result.json())) as { sessions: Array<{ cwd: string }> };
    expect(
      provisionalCatalog.sessions.filter((session) => session.cwd === project),
    ).toEqual([]);
    const response = await creation;
    const body = await response.text();
    if (response.status !== 201)
      throw new Error(
        `Managed session creation failed with ${response.status}: ${body}`,
      );
    await Promise.race([
      finalPublished,
      Bun.sleep(2_000).then(() => {
        throw new Error(
          `final managed identity was not published; response=${body}; observed=${publishedIds.join(",")}`,
        );
      }),
    ]);
    await Bun.sleep(100);
    expect(publishedIds.length).toBeGreaterThan(0);
    expect(publishedIds.every((id) => id === finalId)).toBe(true);
  } finally {
    client.close();
  }
}, 10_000);

