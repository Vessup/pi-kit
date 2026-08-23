import { expect, test } from "bun:test";
import {
  buildNewSessionRequest,
  worktreeNameFromBranch,
} from "../web/client/components/new-session-dialog.tsx";

test("non-worktree sessions use an optional checkout branch without leaking worktree state", () => {
  expect(
    buildNewSessionRequest({
      repository: " /repo ",
      name: " topic session ",
      worktreeEnabled: false,
      branch: "owner/topic",
      branchStartPoint: "origin/owner/topic",
      worktreeName: "stale-worktree-name",
    }),
  ).toEqual({
    cwd: "/repo",
    name: "topic session",
    checkoutBranch: "owner/topic",
    checkoutStartPoint: "origin/owner/topic",
  });
  expect(
    buildNewSessionRequest({
      repository: "/repo",
      name: "",
      worktreeEnabled: false,
      branch: "",
      worktreeName: "",
    }),
  ).toEqual({
    cwd: "/repo",
    name: undefined,
    checkoutBranch: undefined,
    checkoutStartPoint: undefined,
  });
});

test("worktree sessions derive a safe directory name and preserve remote tracking", () => {
  expect(worktreeNameFromBranch("owner/topic")).toBe("owner-topic");
  expect(
    buildNewSessionRequest({
      repository: "/repo",
      name: "",
      worktreeEnabled: true,
      branch: "owner/topic",
      branchStartPoint: "origin/owner/topic",
      worktreeName: "",
    }),
  ).toEqual({
    cwd: "/repo",
    name: undefined,
    worktreeName: "owner-topic",
    worktreeBranch: "owner/topic",
    worktreeStartPoint: "origin/owner/topic",
  });
  expect(() =>
    buildNewSessionRequest({
      repository: "/repo",
      name: "",
      worktreeEnabled: true,
      branch: "",
      worktreeName: "",
    }),
  ).toThrow("Specify a worktree branch or worktree name");
});
