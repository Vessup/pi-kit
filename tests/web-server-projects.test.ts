import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareWebSessions,
  moveWebQueuedMessage,
  moveWebSession,
  moveWebSessionRelative,
  orderWebSessions,
  type WebQueuedMessage,
  type WebSession,
} from "../web/protocol.ts";
import {
  clearSessionProjectCache,
  resolveSessionProject,
} from "../web/server/projects.ts";

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let tempDir: string | undefined;
afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

function session(
  id: string,
  status: WebSession["status"],
  createdAt: number,
  updatedAt: number,
): WebSession {
  return {
    id,
    cwd: "/tmp",
    status,
    source: status === "offline" ? "saved" : "tui",
    createdAt,
    updatedAt,
    messageCount: 0,
  };
}

test("session ordering defaults to creation time and accepts persistent manual moves", () => {
  const older = session("older", "working", 100, 10_000);
  const newer = session("newer", "idle", 200, 300);
  expect(
    [older, newer].sort(compareWebSessions).map((item) => item.id),
  ).toEqual(["newer", "older"]);
  older.updatedAt = 20_000;
  expect(
    [older, newer].sort(compareWebSessions).map((item) => item.id),
  ).toEqual(["newer", "older"]);
  const customOrder = moveWebSession([older, newer], [], "older", "newer");
  expect(
    orderWebSessions([newer, older], customOrder).map((item) => item.id),
  ).toEqual(["older", "newer"]);
  const movedToBottom = moveWebSessionRelative(
    [older, newer],
    customOrder,
    "older",
    { afterId: "newer" },
  );
  expect(
    orderWebSessions([older, newer], movedToBottom).map((item) => item.id),
  ).toEqual(["newer", "older"]);
  const newestInactive = session("inactive", "offline", 300, 400);
  expect(
    [older, newestInactive, newer]
      .sort(compareWebSessions)
      .map((item) => item.id),
  ).toEqual(["inactive", "newer", "older"]);
});

test("queued follow-ups can move into any insertion slot without losing attachments", () => {
  const queue: WebQueuedMessage[] = [
    { id: "first", message: "first" },
    {
      id: "second",
      message: "second",
      images: [{ type: "image", data: "image", mimeType: "image/png" }],
    },
    { id: "third", message: "third" },
  ];
  expect(
    moveWebQueuedMessage(queue, "third", { beforeId: "first" }).map(
      (item) => item.id,
    ),
  ).toEqual(["third", "first", "second"]);
  const movedToEnd = moveWebQueuedMessage(queue, "first", { afterId: "third" });
  expect(movedToEnd.map((item) => item.id)).toEqual([
    "second",
    "third",
    "first",
  ]);
  expect(movedToEnd[0]?.images).toEqual(queue[1]?.images);
  expect(movedToEnd[0]?.images).not.toBe(queue[1]?.images);
});

test("linked Git worktrees resolve to the same sidebar project", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-project-test-"));
  const repository = join(tempDir, "project");
  const worktree = join(tempDir, "project-feature");
  await Bun.$`git init -q ${repository}`.env(gitEnv);
  await Bun.$`git -C ${repository} config user.name test`.env(gitEnv);
  await Bun.$`git -C ${repository} config user.email test@example.com`.env(
    gitEnv,
  );
  await Bun.write(join(repository, "README.md"), "test\n");
  await Bun.$`git -C ${repository} add README.md`.env(gitEnv);
  await Bun.$`git -C ${repository} commit -qm initial`.env(gitEnv);
  await Bun.$`git -C ${repository} worktree add -q -b feature ${worktree}`.env(
    gitEnv,
  );
  clearSessionProjectCache();
  const mainProject = resolveSessionProject(repository);
  const worktreeProject = resolveSessionProject(worktree);
  expect(mainProject.id).toBe(worktreeProject.id);
  expect(mainProject.name).toBe("project");
  expect(mainProject.root).toBe(await realpath(repository));
  expect(worktreeProject.root).toBe(await realpath(repository));
});

test("Git projects expose checkout roots for submodules and bare repositories", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-kit-project-root-test-"));
  const repository = join(tempDir, "project");
  const childRepository = join(tempDir, "child-source");
  const submodule = join(repository, "nested");
  const bareRepository = join(tempDir, "archive.git");
  for (const path of [repository, childRepository]) {
    await Bun.$`git init -q ${path}`.env(gitEnv);
    await Bun.$`git -C ${path} config user.name test`.env(gitEnv);
    await Bun.$`git -C ${path} config user.email test@example.com`.env(gitEnv);
    await Bun.write(join(path, "README.md"), "test\n");
    await Bun.$`git -C ${path} add README.md`.env(gitEnv);
    await Bun.$`git -C ${path} commit -qm initial`.env(gitEnv);
  }
  await Bun.$`git -c protocol.file.allow=always -C ${repository} submodule add -q ${childRepository} nested`.env(
    gitEnv,
  );
  await Bun.$`git init -q --bare ${bareRepository}`.env(gitEnv);
  clearSessionProjectCache();
  expect(resolveSessionProject(submodule).root).toBe(await realpath(submodule));
  expect(resolveSessionProject(bareRepository).root).toBe(
    await realpath(bareRepository),
  );
});

