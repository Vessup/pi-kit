import { readFile } from "node:fs/promises";
import type { ServerStateFile, WebSession } from "../web/protocol.ts";

// Every daemon startup would otherwise pay a full vite build before writing
// its state file. Let the first daemon build the assets once and later daemons
// in these integration tests reuse them.
process.env.PI_WEB_SKIP_ASSET_BUILD = "1";

export async function waitForState(
  path: string,
  activeChild?: Bun.Subprocess,
): Promise<ServerStateFile> {
  // Generous budget: the first daemon of a run may still need to build the
  // client assets, and CI runners share CPUs with sibling jobs.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    // Fail fast with the real cause when the daemon died instead of waiting
    // out the whole budget for a state file that can never appear.
    if (activeChild?.exitCode !== null && activeChild?.exitCode !== undefined)
      throw new Error(
        `web server exited with code ${activeChild.exitCode} before creating its state file`,
      );
    try {
      return JSON.parse(await readFile(path, "utf8")) as ServerStateFile;
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error("web server state file was not created");
}

export function browserSocket(
  url: string,
  origin = new URL(url.replace(/^ws/, "http")).origin,
): WebSocket {
  // Bun's WebSocket client accepts request headers as its second argument.
  return new WebSocket(url, {
    headers: { Origin: origin },
  } as unknown as string[]);
}

export function sessionCommand(
  url: string,
  sessionId: string,
  command: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("session command timed out"));
    }, 10_000);
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "client.command_hello" }));
      socket.send(
        JSON.stringify({
          type: "client.command",
          requestId,
          sessionId,
          command,
        }),
      );
    };
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        error?: string;
        data?: unknown;
      };
      if (message.type === "server.snapshot") {
        clearTimeout(timeout);
        socket.close();
        reject(
          new Error(
            "command-only websocket unexpectedly received the session catalog",
          ),
        );
        return;
      }
      if (message.type !== "server.response" || message.requestId !== requestId)
        return;
      clearTimeout(timeout);
      socket.close();
      if (message.success) resolve(message.data);
      else reject(new Error(message.error ?? "session command failed"));
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("session command websocket failed"));
    };
  });
}

export function semanticHistory(url: string, sessionId: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("semantic history test timed out"));
    }, 3_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        entries?: unknown[];
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      }
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(message.entries ?? []);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("semantic websocket failed"));
    };
  });
}

export function websocketSnapshot(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("websocket snapshot timed out"));
    }, 3_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message: unknown = JSON.parse(String(data));
      if (
        !message ||
        typeof message !== "object" ||
        !("type" in message) ||
        message.type !== "server.snapshot"
      )
        return;
      clearTimeout(timeout);
      socket.close();
      resolve(message);
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("websocket connection failed"));
    };
  });
}

export function nativeLifecycleStatuses(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const statuses: string[] = [];
    const socket = browserSocket(url);
    let started = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("native lifecycle status update timed out"));
    }, 3_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        session?: WebSession;
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId &&
        !started
      ) {
        started = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_start" },
          }),
        );
        return;
      }
      if (
        !started ||
        message.type !== "server.session" ||
        message.session?.id !== sessionId
      )
        return;
      if (message.session.status === "working" && statuses.length === 0) {
        statuses.push("working");
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
      } else if (
        message.session.status === "idle" &&
        statuses[0] === "working" &&
        statuses.length === 1
      ) {
        statuses.push("idle");
        agent.send(
          JSON.stringify({
            type: "agent.update",
            session: {
              ...message.session,
              status: "working",
              updatedAt: Date.now(),
            },
          }),
        );
      } else if (message.session.status === "idle" && statuses.length === 2) {
        statuses.push("idle");
        clearTimeout(timeout);
        socket.close();
        resolve(statuses);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("native lifecycle websocket failed"));
    };
  });
}

export function nativeUpdatePayload(
  url: string,
  sessionId: string,
  agent: WebSocket,
  session: WebSession,
): Promise<WebSession> {
  return new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    let updateSent = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("native update metadata timed out"));
    }, 3_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        session?: WebSession;
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId &&
        !updateSent
      ) {
        updateSent = true;
        agent.send(JSON.stringify({ type: "agent.update", session }));
        return;
      }
      if (
        !updateSent ||
        message.type !== "server.session" ||
        message.session?.id !== sessionId
      )
        return;
      clearTimeout(timeout);
      socket.close();
      resolve(message.session);
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("native update websocket failed"));
    };
  });
}

export async function queuedFollowUpDeliveryOrder(
  url: string,
  sessionId: string,
  agent: WebSocket,
  completionEvent: "agent_settled" | "agent_end" = "agent_settled",
): Promise<string[]> {
  const order: string[] = [];
  let deliveryStarted = false;
  let settledSent = false;
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string; message?: string };
    };
    if (
      message.type !== "agent.command" ||
      message.command?.type !== "prompt" ||
      !message.requestId
    )
      return;
    order.push(
      deliveryStarted ? "prompt-after-transcript" : "prompt-before-transcript",
    );
    agent.send(
      JSON.stringify({
        type: "agent.response",
        requestId: message.requestId,
        success: true,
      }),
    );
  };
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("queued delivery transition timed out"));
    }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        event?: {
          type?: string;
          phase?: string;
          item?: { id?: string };
          queue?: unknown[];
        };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "queued transcript message",
            streamingBehavior: "followUp",
          }),
        );
      }
      if (message.type !== "server.event") return;
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 1 &&
        !settledSent
      ) {
        settledSent = true;
        if (completionEvent === "agent_settled") {
          agent.send(
            JSON.stringify({
              type: "agent.event",
              sessionId,
              event: { type: "agent_end" },
            }),
          );
        }
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: completionEvent },
          }),
        );
      }
      if (
        message.event?.type === "web_queue_delivery" &&
        message.event.phase === "started"
      ) {
        deliveryStarted = true;
        order.push("transcript");
      }
      if (
        message.event?.type === "web_queue_update" &&
        settledSent &&
        message.event.queue?.length === 0
      ) {
        order.push("queue-cleared");
        clearTimeout(timeout);
        socket.close();
        resolve(order);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("queued delivery websocket failed"));
    };
  });
}

export async function stoppedOverflowCompactionDeliversQueuedFollowUp(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<string | undefined> {
  let behavior: string | undefined;
  let lifecycleSent = false;
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string; streamingBehavior?: string };
    };
    if (
      message.type !== "agent.command" ||
      message.command?.type !== "prompt" ||
      !message.requestId
    )
      return;
    behavior = message.command.streamingBehavior;
    agent.send(
      JSON.stringify({
        type: "agent.response",
        requestId: message.requestId,
        success: true,
      }),
    );
  };
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("stopped compaction did not advance the queue"));
    }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        event?: { type?: string; queue?: unknown[] };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "run after stopped compaction",
            streamingBehavior: "followUp",
          }),
        );
      }
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 1 &&
        !lifecycleSent
      ) {
        lifecycleSent = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: {
              type: "compaction_start",
              reason: "overflow",
              willRetry: true,
            },
          }),
        );
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: {
              type: "compaction_end",
              reason: "overflow",
              aborted: false,
              willRetry: true,
            },
          }),
        );
        // Stopping the aborted turn can prevent the advertised retry from
        // starting, leaving agent_settled as the authoritative idle boundary.
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_settled" },
          }),
        );
      }
      if (
        lifecycleSent &&
        behavior &&
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 0
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(behavior);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("stopped compaction queue websocket failed"));
    };
  });
}

export async function steerQueuedFollowUpNow(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<{
  behavior?: string;
  transcriptBeforePrompt: boolean;
  queueCleared: boolean;
}> {
  let deliveryStarted = false;
  let deliveryStartedWhenPrompted = false;
  let behavior: string | undefined;
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string; streamingBehavior?: string };
    };
    if (
      message.type !== "agent.command" ||
      message.command?.type !== "prompt" ||
      !message.requestId
    )
      return;
    behavior = message.command.streamingBehavior;
    deliveryStartedWhenPrompted = deliveryStarted;
    agent.send(
      JSON.stringify({
        type: "agent.response",
        requestId: message.requestId,
        success: true,
      }),
    );
  };
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const queueRequestId = crypto.randomUUID();
    const steerRequestId = crypto.randomUUID();
    let steerSent = false;
    let steerSucceeded = false;
    let queueCleared = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("immediate queued steer timed out"));
    }, 10_000);
    const finish = () => {
      if (!steerSucceeded || !queueCleared || !behavior) return;
      clearTimeout(timeout);
      socket.close();
      resolve({
        behavior,
        transcriptBeforePrompt: deliveryStartedWhenPrompted,
        queueCleared,
      });
    };
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        event?: {
          type?: string;
          phase?: string;
          queue?: Array<{ id?: string }>;
        };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId: queueRequestId,
            sessionId,
            message: "steer this now",
            streamingBehavior: "followUp",
          }),
        );
      }
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.some((item) => item.id === queueRequestId) &&
        !steerSent
      ) {
        steerSent = true;
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: steerRequestId,
            sessionId,
            command: { type: "steer_queue_item", itemId: queueRequestId },
          }),
        );
      }
      if (
        message.event?.type === "web_queue_delivery" &&
        message.event.phase === "started"
      )
        deliveryStarted = true;
      if (
        steerSent &&
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 0
      ) {
        queueCleared = true;
        finish();
      }
      if (
        message.type === "server.response" &&
        message.requestId === steerRequestId
      ) {
        if (message.success === false) {
          clearTimeout(timeout);
          socket.close();
          reject(new Error("queued steer was rejected"));
          return;
        }
        steerSucceeded = true;
        finish();
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("immediate queued steer websocket failed"));
    };
  });
}

export async function idleQueueReplacementStartsAutomatically(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<string | undefined> {
  let behavior: string | undefined;
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    let replaced = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("idle replacement queue timed out"));
    }, 10_000);
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string; streamingBehavior?: string };
      };
      if (
        message.type !== "agent.command" ||
        message.command?.type !== "prompt" ||
        !message.requestId
      )
        return;
      behavior = message.command.streamingBehavior;
      agent.send(
        JSON.stringify({
          type: "agent.response",
          requestId: message.requestId,
          success: true,
        }),
      );
    };
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        session?: { id?: string; status?: string };
        event?: { type?: string; queue?: unknown[] };
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (message.type === "server.history") {
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_settled" },
          }),
        );
      }
      if (
        !replaced &&
        message.type === "server.session" &&
        message.session?.id === sessionId &&
        message.session.status === "idle"
      ) {
        replaced = true;
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId,
            sessionId,
            command: {
              type: "replace_queue",
              queue: [{ id: "idle-replacement", message: "deliver from idle" }],
            },
          }),
        );
      }
      if (
        replaced &&
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 0
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(behavior);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("idle replacement queue websocket failed"));
    };
  });
}

export async function rejectedPromptPreservesLegacyQueueFallback(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<string | undefined> {
  let queuedBehavior: string | undefined;
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const queueRequestId = crypto.randomUUID();
    const rejectedRequestId = crypto.randomUUID();
    let completionSent = false;
    let rejectionSent = false;
    let rejectionObserved = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("rejected prompt queue fallback timed out"));
    }, 10_000);
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: {
          type?: string;
          message?: string;
          streamingBehavior?: string;
        };
      };
      if (
        message.type !== "agent.command" ||
        message.command?.type !== "prompt" ||
        !message.requestId
      )
        return;
      if (message.command.message === "reject during grace") {
        // Settlement belongs to the run that emitted agent_end, not this admitted
        // prompt. Its later rejection must still roll back optimistic working state.
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_settled" },
          }),
        );
        setTimeout(
          () =>
            agent.send(
              JSON.stringify({
                type: "agent.response",
                requestId: message.requestId,
                success: false,
                error: "rejected for test",
              }),
            ),
          10,
        );
      } else if (message.command.message === "deliver despite rejection") {
        queuedBehavior = message.command.streamingBehavior;
        agent.send(
          JSON.stringify({
            type: "agent.response",
            requestId: message.requestId,
            success: true,
          }),
        );
      }
    };
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        session?: { id?: string; status?: string };
        event?: { type?: string; queue?: unknown[] };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId: queueRequestId,
            sessionId,
            message: "deliver despite rejection",
            streamingBehavior: "followUp",
          }),
        );
      }
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 1 &&
        !completionSent
      ) {
        completionSent = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
      }
      if (
        completionSent &&
        !rejectionSent &&
        message.type === "server.session" &&
        message.session?.id === sessionId &&
        message.session.status === "idle"
      ) {
        rejectionSent = true;
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId: rejectedRequestId,
            sessionId,
            message: "reject during grace",
          }),
        );
      }
      if (
        message.type === "server.response" &&
        message.requestId === rejectedRequestId &&
        message.success === false
      )
        rejectionObserved = true;
      if (
        rejectionObserved &&
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 0
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(queuedBehavior);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("rejected prompt queue fallback websocket failed"));
    };
  });
}

export async function lateSettlementDoesNotBurstQueue(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<number[]> {
  const promptCounts: number[] = [];
  let promptCount = 0;
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const replaceRequestId = crypto.randomUUID();
    let completionSent = false;
    let secondCompletionSent = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("late settlement queue test timed out"));
    }, 10_000);
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string };
      };
      if (
        message.type !== "agent.command" ||
        message.command?.type !== "prompt" ||
        !message.requestId
      )
        return;
      promptCount += 1;
      agent.send(
        JSON.stringify({
          type: "agent.response",
          requestId: message.requestId,
          success: true,
        }),
      );
      if (promptCount === 1) {
        setTimeout(
          () =>
            agent.send(
              JSON.stringify({
                type: "agent.event",
                sessionId,
                event: { type: "agent_settled" },
              }),
            ),
          10,
        );
        setTimeout(() => {
          promptCounts.push(promptCount);
          secondCompletionSent = true;
          agent.send(
            JSON.stringify({
              type: "agent.event",
              sessionId,
              event: { type: "agent_end" },
            }),
          );
        }, 160);
      }
    };
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        event?: { type?: string; queue?: unknown[] };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.command",
            requestId: replaceRequestId,
            sessionId,
            command: {
              type: "replace_queue",
              queue: [
                { id: "late-1", message: "first" },
                { id: "late-2", message: "second" },
              ],
            },
          }),
        );
      }
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 2 &&
        !completionSent
      ) {
        completionSent = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
      }
      if (
        secondCompletionSent &&
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 0
      ) {
        promptCounts.push(promptCount);
        clearTimeout(timeout);
        socket.close();
        resolve(promptCounts);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("late settlement queue websocket failed"));
    };
  });
}

export async function promptAdmissionStatus(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<string[]> {
  const statuses: string[] = [];
  agent.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type?: string;
      requestId?: string;
      command?: { type?: string };
    };
    if (
      message.type === "agent.command" &&
      message.command?.type === "prompt" &&
      message.requestId
    ) {
      agent.send(
        JSON.stringify({
          type: "agent.response",
          requestId: message.requestId,
          success: true,
        }),
      );
    }
  };
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    let prompted = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("prompt admission status timed out"));
    }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        success?: boolean;
        session?: { id?: string; status?: string };
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (message.type === "server.history") {
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_settled" },
          }),
        );
      }
      if (
        message.type === "server.session" &&
        message.session?.id === sessionId &&
        message.session.status === "idle" &&
        !prompted
      ) {
        prompted = true;
        statuses.push("idle");
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "start immediately",
          }),
        );
      } else if (
        prompted &&
        message.type === "server.session" &&
        message.session?.id === sessionId &&
        message.session.status === "working"
      ) {
        if (statuses.at(-1) !== "working") statuses.push("working");
      }
      if (
        message.type === "server.response" &&
        message.requestId === requestId
      ) {
        clearTimeout(timeout);
        socket.close();
        if (!message.success) reject(new Error("prompt admission failed"));
        else resolve(statuses);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("prompt admission websocket failed"));
    };
  });
}

export async function promptAcknowledgementLossBecomesUncertain(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<boolean> {
  return await new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const requestId = crypto.randomUUID();
    let completionSent = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("prompt acknowledgement uncertainty timed out"));
    }, 10_000);
    agent.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        requestId?: string;
        command?: { type?: string };
      };
      // This deliberately destroys the shared agent connection and must remain the
      // final helper in the aggregated native-session test below.
      if (
        message.type === "agent.command" &&
        message.command?.type === "prompt" &&
        message.requestId
      )
        agent.close();
    };
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        event?: {
          type?: string;
          phase?: string;
          queue?: Array<{ deliveryState?: string }>;
        };
      };
      if (message.type === "server.snapshot") {
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
        socket.send(
          JSON.stringify({
            type: "client.prompt",
            requestId,
            sessionId,
            message: "do not redeliver",
            streamingBehavior: "followUp",
          }),
        );
      }
      if (
        message.event?.type === "web_queue_update" &&
        message.event.queue?.length === 1 &&
        !completionSent
      ) {
        completionSent = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_end" },
          }),
        );
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: { type: "agent_settled" },
          }),
        );
      }
      if (
        message.event?.type === "web_queue_delivery" &&
        message.event.phase === "uncertain"
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(true);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("prompt acknowledgement uncertainty websocket failed"));
    };
  });
}

export async function compactionLifecycle(
  url: string,
  sessionId: string,
  agent: WebSocket,
): Promise<{
  states: Array<{ reason?: string; status: string }>;
  historyReset: boolean;
  completionNotice: string | undefined;
}> {
  return await new Promise((resolve, reject) => {
    const states: Array<{ reason?: string; status: string }> = [];
    let historyReset = false;
    let completionNotice: string | undefined;
    const socket = browserSocket(url);
    let started = false;
    let ended = false;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("compaction lifecycle timed out"));
    }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        replace?: boolean;
        entries?: Array<{ id?: string; message?: { content?: unknown } }>;
        event?: {
          type?: string;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
        session?: {
          id?: string;
          status?: string;
          compaction?: { reason?: string };
        };
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId &&
        !started
      ) {
        started = true;
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: {
              type: "compaction_start",
              reason: "overflow",
              startedAt: Date.now(),
              willRetry: true,
            },
          }),
        );
      }
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId &&
        message.replace &&
        message.entries?.some(
          (entry) => entry.id === "web-compaction-compact-1",
        )
      ) {
        const serialized = JSON.stringify(message.entries);
        historyReset =
          serialized.includes("compacted summary") &&
          serialized.includes("after compaction") &&
          !serialized.includes("before compaction");
        return;
      }
      if (
        message.type === "server.event" &&
        message.event?.type === "message_end"
      ) {
        completionNotice = message.event.message?.content?.find(
          (part) => part.type === "text",
        )?.text;
      }
      if (
        message.type !== "server.session" ||
        message.session?.id !== sessionId ||
        typeof message.session.status !== "string"
      )
        return;
      if (message.session.compaction?.reason === "overflow" && !ended) {
        states.push({
          reason: message.session.compaction.reason,
          status: message.session.status,
        });
        ended = true;
        agent.send(
          JSON.stringify({
            type: "agent.history",
            sessionId,
            entries: [
              {
                type: "message",
                id: "old-1",
                message: { role: "assistant", content: "before compaction" },
              },
              {
                type: "compaction",
                id: "compact-1",
                timestamp: new Date().toISOString(),
                summary: "compacted summary",
              },
              {
                type: "message",
                id: "new-1",
                message: { role: "user", content: "after compaction" },
              },
            ],
          }),
        );
        agent.send(
          JSON.stringify({
            type: "agent.event",
            sessionId,
            event: {
              type: "compaction_end",
              reason: "overflow",
              aborted: false,
              willRetry: false,
            },
          }),
        );
      } else if (ended && !message.session.compaction) {
        states.push({ status: message.session.status });
        clearTimeout(timeout);
        socket.close();
        resolve({ states, historyReset, completionNotice });
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("compaction lifecycle websocket failed"));
    };
  });
}

export function waitForSemanticHistory(
  url: string,
  sessionId: string,
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const socket = browserSocket(url);
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("semantic history timed out"));
    }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "client.hello" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        sessionId?: string;
        entries?: unknown[];
      };
      if (message.type === "server.snapshot")
        socket.send(JSON.stringify({ type: "client.subscribe", sessionId }));
      if (
        message.type === "server.history" &&
        message.sessionId === sessionId
      ) {
        clearTimeout(timeout);
        socket.close();
        resolve(message.entries ?? []);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("semantic websocket failed"));
    };
  });
}

export async function waitForMirroredSession(port: number): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions`);
    const payload = (await response.json()) as {
      sessions: Array<{ id: string; source: string; status: string }>;
    };
    const session = payload.sessions.find(
      (item) => item.source === "tui" && item.status !== "offline",
    );
    if (session) return session.id;
    await Bun.sleep(50);
  }
  throw new Error("native Pi session did not register with the web server");
}

