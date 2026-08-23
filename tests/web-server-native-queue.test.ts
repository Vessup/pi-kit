import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  join,
} from "node:path";
import {
  compactionLifecycle,
  idleQueueReplacementStartsAutomatically,
  lateSettlementDoesNotBurstQueue,
  promptAcknowledgementLossBecomesUncertain,
  promptAdmissionStatus,
  queuedFollowUpDeliveryOrder,
  rejectedPromptPreservesLegacyQueueFallback,
  steerQueuedFollowUpNow,
  stoppedOverflowCompactionDeliversQueuedFollowUp,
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

test("native sessions expose queued-delivery ordering and context compaction lifecycle", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-queued-delivery-test-"));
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
  const sessionId = `queued-${crypto.randomUUID()}`;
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
    agent.onerror = () => reject(new Error("native agent websocket failed"));
  });
  await Bun.sleep(25);
  const socketUrl = `ws://127.0.0.1:${port}/ws/client`;
  expect(await steerQueuedFollowUpNow(socketUrl, sessionId, agent)).toEqual({
    behavior: "steer",
    transcriptBeforePrompt: true,
    queueCleared: true,
  });
  expect(
    await queuedFollowUpDeliveryOrder(socketUrl, sessionId, agent),
  ).toEqual(["transcript", "prompt-after-transcript", "queue-cleared"]);
  // Compatibility path for native bridges loaded before agent_settled forwarding
  // was added: agent_end still advances the durable queue after a short grace.
  expect(
    await queuedFollowUpDeliveryOrder(socketUrl, sessionId, agent, "agent_end"),
  ).toEqual(["transcript", "prompt-after-transcript", "queue-cleared"]);
  expect(
    await idleQueueReplacementStartsAutomatically(socketUrl, sessionId, agent),
  ).toBe("followUp");
  expect(
    await rejectedPromptPreservesLegacyQueueFallback(
      socketUrl,
      sessionId,
      agent,
    ),
  ).toBe("followUp");
  expect(
    await lateSettlementDoesNotBurstQueue(socketUrl, sessionId, agent),
  ).toEqual([1, 2]);
  expect(await promptAdmissionStatus(socketUrl, sessionId, agent)).toEqual([
    "idle",
    "working",
  ]);
  expect(
    await stoppedOverflowCompactionDeliversQueuedFollowUp(
      socketUrl,
      sessionId,
      agent,
    ),
  ).toBe("followUp");
  expect(await compactionLifecycle(socketUrl, sessionId, agent)).toEqual({
    states: [{ reason: "overflow", status: "working" }, { status: "idle" }],
    historyReset: true,
    // Overflow compaction completes server-side and announces "Compaction
    // complete." to subscribed clients just like a manual /compact.
    completionNotice: "Compaction complete.",
  });
  const compactedHistory = JSON.stringify(
    await waitForSemanticHistory(socketUrl, sessionId),
  );
  expect(compactedHistory).toContain("compacted summary");
  expect(compactedHistory).toContain("after compaction");
  expect(compactedHistory).not.toContain("before compaction");
  agent.send(
    JSON.stringify({
      type: "agent.event",
      sessionId,
      event: { type: "agent_start" },
    }),
  );
  await Bun.sleep(25);
  expect(
    await promptAcknowledgementLossBecomesUncertain(
      socketUrl,
      sessionId,
      agent,
    ),
  ).toBe(true);
  agent.close();
}, 100_000);
