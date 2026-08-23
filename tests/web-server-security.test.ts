import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSession } from "../web/protocol.ts";
import { WORKTREE_SESSION_ENTRY } from "../web/server/worktrees.ts";
import {
  browserSocket,
  nativeLifecycleStatuses,
  nativeUpdatePayload,
  semanticHistory,
  waitForState,
  websocketSnapshot,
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

test("Bun web server keeps tokenless clients inside localhost and same-origin trust boundaries", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-web-test-"));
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

  const state = await waitForState(statePath, child);
  const { port } = state;
  expect(port).toBeGreaterThan(0);

  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  expect(health.ok).toBe(true);
  expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

  const app = await fetch(`http://127.0.0.1:${port}/`);
  expect(await app.text()).toContain('<div id="root"></div>');

  for (const headers of [
    { "content-type": "text/plain", Origin: "https://attacker.example" },
    { "content-type": "text/plain" },
  ]) {
    const forbidden = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: tempDir }),
    });
    expect(forbidden.status).toBe(403);
  }
  const forbiddenTailscale = await fetch(
    `http://127.0.0.1:${port}/api/tailscale`,
    {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        Origin: "https://attacker.example",
      },
      body: JSON.stringify({ enabled: false }),
    },
  );
  expect(forbiddenTailscale.status).toBe(403);

  const reboundOrigin = await fetch(`http://127.0.0.1:${port}/api/tailscale`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Host: "attacker.example",
      Origin: "https://attacker.example",
    },
    body: JSON.stringify({ enabled: false }),
  });
  expect(reboundOrigin.status).toBe(403);

  const trustedLocalOrigin = await fetch(
    `http://127.0.0.1:${port}/api/tailscale`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ enabled: false, httpsPort: 443 }),
    },
  );
  expect(trustedLocalOrigin.status).toBe(200);

  const snapshot = (await websocketSnapshot(
    `ws://127.0.0.1:${port}/ws/client`,
  )) as {
    type: string;
    sessions: unknown[];
  };
  expect(snapshot.type).toBe("server.snapshot");
  expect(Array.isArray(snapshot.sessions)).toBe(true);

  for (const [path, origin] of [
    ["/ws/client", "https://attacker.example"],
    ["/ws/agent", `http://127.0.0.1:${port}`],
  ] as const) {
    await new Promise<void>((resolve, reject) => {
      const untrusted = browserSocket(`ws://127.0.0.1:${port}${path}`, origin);
      const timeout = setTimeout(
        () => reject(new Error(`browser origin was accepted by ${path}`)),
        1_000,
      );
      untrusted.onopen = () => {
        clearTimeout(timeout);
        untrusted.close();
        reject(new Error(`browser origin was accepted by ${path}`));
      };
      untrusted.onerror = () => {
        clearTimeout(timeout);
        resolve();
      };
      untrusted.onclose = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
  }
  await new Promise<void>((resolve, reject) => {
    const forwarded = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`, {
      headers: { "X-Forwarded-Host": "pi-web.example.ts.net" },
    } as unknown as string[]);
    const timeout = setTimeout(
      () => reject(new Error("forwarded agent websocket did not close")),
      1_000,
    );
    forwarded.onopen = () => {
      clearTimeout(timeout);
      forwarded.close();
      reject(new Error("forwarded agent websocket was accepted"));
    };
    forwarded.onerror = () => {
      clearTimeout(timeout);
      resolve();
    };
    forwarded.onclose = () => {
      clearTimeout(timeout);
      resolve();
    };
  });

  const sessionId = `semantic-${crypto.randomUUID()}`;
  const managedWorktree = {
    path: join(tempDir, "worktree"),
    repoRoot: tempDir,
    name: "worktree",
    branch: "feature",
    branchCreated: false,
  };
  const nativeSession: WebSession = {
    id: sessionId,
    cwd: tempDir,
    status: "idle",
    source: "tui",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messageCount: 1,
  };
  const agent = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
  await new Promise<void>((resolve, reject) => {
    agent.onopen = () => {
      agent.send(
        JSON.stringify({
          type: "agent.hello",
          session: nativeSession,
          entries: [
            {
              id: "entry-1",
              type: "message",
              message: { role: "user", content: "semantic history" },
            },
            {
              id: "worktree-1",
              type: "custom",
              customType: WORKTREE_SESSION_ENTRY,
              data: managedWorktree,
            },
          ],
        }),
      );
      resolve();
    };
    agent.onerror = () => reject(new Error("native agent websocket failed"));
  });
  const registrationDeadline = Date.now() + 3_000;
  let registered = false;
  while (Date.now() < registrationDeadline) {
    const catalog = (await fetch(
      `http://127.0.0.1:${port}/api/sessions`,
    ).then((response) => response.json())) as {
      sessions: Array<{ id: string }>;
    };
    if (catalog.sessions.some((session) => session.id === sessionId)) {
      registered = true;
      break;
    }
    await Bun.sleep(10);
  }
  expect(registered).toBe(true);
  const history = await semanticHistory(
    `ws://127.0.0.1:${port}/ws/client`,
    sessionId,
  );
  expect(history).toHaveLength(1);
  const updated = await nativeUpdatePayload(
    `ws://127.0.0.1:${port}/ws/client`,
    sessionId,
    agent,
    {
      ...nativeSession,
      updatedAt: Date.now() + 1,
      messageCount: 2,
    },
  );
  expect(updated.managedWorktree).toEqual(managedWorktree);
  expect(
    await nativeLifecycleStatuses(
      `ws://127.0.0.1:${port}/ws/client`,
      sessionId,
      agent,
    ),
  ).toEqual(["working", "idle", "idle"]);
  agent.close();
}, 15_000);

