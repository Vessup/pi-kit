import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

export const WORKTREE_SESSION_ENTRY = "vessup-managed-worktree";

export function validateWorktreeName(input: string): string {
  const name = input.trim();
  if (!name) throw new Error("Missing worktree name");
  if (
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\")
  ) {
    throw new Error(
      "Worktree name must be one safe path segment without '..', '/' or '\\'",
    );
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name))
    throw new Error(
      "Worktree name may contain only letters, numbers, '.', '_' and '-'",
    );
  return name;
}

const GIT_COMMAND_TIMEOUT_MS = 30_000;
const GIT_WORKTREE_MUTATION_TIMEOUT_MS = 10 * 60_000;

export function gitCommandTimeoutMs(args: readonly string[]): number {
  const commandIndex = args[0] === "-C" ? 2 : 0;
  return args[commandIndex] === "worktree" &&
    (args[commandIndex + 1] === "add" || args[commandIndex + 1] === "remove")
    ? GIT_WORKTREE_MUTATION_TIMEOUT_MS
    : GIT_COMMAND_TIMEOUT_MS;
}

function spawnGit(args: string[]) {
  const timeout = gitCommandTimeoutMs(args);
  const result = spawnSync("git", args, {
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
  });
  if (
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
    result.signal
  ) {
    throw new Error(`git ${args.join(" ")} did not finish within ${timeout}ms`);
  }
  return result;
}

/** Validate a short local branch name while allowing namespaced branches such as owner/topic. */
function validateLocalBranchNameInput(input: string): string {
  const branch = input.trim();
  if (!branch) throw new Error("Missing local branch name");
  if (branch.includes("\0"))
    throw new Error("Local branch name contains a NUL byte");
  if (branch.startsWith("refs/"))
    throw new Error(
      "Local branch must be a short branch name, not a refs/... path",
    );
  return branch;
}

export function validateLocalBranchName(input: string): string {
  const branch = validateLocalBranchNameInput(input);
  const result = spawnGit(["check-ref-format", "--branch", branch]);
  if (result.status !== 0) {
    throw new Error(
      `Invalid local branch name ${JSON.stringify(branch)}: ${result.stderr?.trim() || result.error?.message || "git check-ref-format rejected it"}`,
    );
  }
  return branch;
}

async function validateLocalBranchNameAsync(input: string): Promise<string> {
  const branch = validateLocalBranchNameInput(input);
  const result = await spawnGitAsync(["check-ref-format", "--branch", branch]);
  if (result.status !== 0) {
    throw new Error(
      `Invalid local branch name ${JSON.stringify(branch)}: ${result.stderr || "git check-ref-format rejected it"}`,
    );
  }
  return branch;
}

function gitOutput(cwd: string, args: string[]): string {
  const result = spawnGit(["-C", cwd, ...args]);
  if (result.status !== 0) {
    const error =
      result.stderr?.trim() ||
      result.error?.message ||
      `git ${args.join(" ")} failed`;
    throw new Error(error);
  }
  return result.stdout?.trim() ?? "";
}

type AsyncGitResult = { status: number | null; stdout: string; stderr: string };

function spawnGitAsync(args: string[]): Promise<AsyncGitResult> {
  const timeout = gitCommandTimeoutMs(args);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut || signal) {
        rejectPromise(
          new Error(`git ${args.join(" ")} did not finish within ${timeout}ms`),
        );
        return;
      }
      resolvePromise({ status, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function gitOutputAsync(cwd: string, args: string[]): Promise<string> {
  const result = await spawnGitAsync(["-C", cwd, ...args]);
  if (result.status !== 0)
    throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

/** Require the Git features used for absolute paths and NUL-delimited worktree records. */
export function validateGitVersion(versionOutput: string): void {
  const match = versionOutput
    .trim()
    .match(/^git version (\d+)\.(\d+)\.(\d+)(?:\D|$)/);
  if (!match)
    throw new Error(
      `Could not determine Git version from: ${versionOutput.trim() || "empty output"}`,
    );
  const version = match.slice(1, 4).map(Number);
  const major = version[0] ?? 0;
  const minor = version[1] ?? 0;
  if (major < 2 || (major === 2 && minor < 36)) {
    throw new Error(
      `Git 2.36.0 or newer is required (found ${version.slice(0, 3).join(".")})`,
    );
  }
}

function ensureSupportedGit(): void {
  const result = spawnGit(["--version"]);
  if (result.status !== 0)
    throw new Error(
      result.stderr?.trim() ||
        result.error?.message ||
        "Could not run git --version",
    );
  validateGitVersion(result.stdout ?? "");
}

async function ensureSupportedGitAsync(): Promise<void> {
  const result = await spawnGitAsync(["--version"]);
  if (result.status !== 0)
    throw new Error(result.stderr || "Could not run git --version");
  validateGitVersion(result.stdout);
}

export type WorktreeRef = { kind: "branch" | "detached"; value: string };

export type RepositoryBranches = {
  /** Short local branch names, e.g. "main" or "owner/topic". */
  local: string[];
  /** Remote-tracking branches including their remote prefix, e.g. "origin/main". */
  remote: string[];
};

/** List local and remote-tracking branches for autocomplete in the browser. */
export function listRepositoryBranches(cwd: string): RepositoryBranches {
  const output = gitOutput(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/heads",
    "refs/remotes",
  ]);
  const local: string[] = [];
  const remote: string[] = [];
  for (const ref of output.split("\n")) {
    if (ref.startsWith("refs/heads/"))
      local.push(ref.slice("refs/heads/".length));
    else if (ref.startsWith("refs/remotes/")) {
      const short = ref.slice("refs/remotes/".length);
      // The symbolic remote HEAD is not a branch anyone can check out.
      if (!short.endsWith("/HEAD")) remote.push(short);
    }
  }
  return { local, remote };
}

export type ExistingWebWorktree = {
  path: string;
  repoRoot: string;
  ref: WorktreeRef;
};
export type CreateWebWorktreeOptions = { branch?: string; startPoint?: string };
export type CreatedWebWorktree = {
  path: string;
  repoRoot: string;
  /** Safe directory segment below .pi/worktrees. */
  name: string;
  /** Local branch checked out in the managed worktree. */
  branch: string;
  /** Whether this operation created the local branch and therefore owns its cleanup. */
  branchCreated: boolean;
  /** Commit/ref used to initialize a newly created branch. */
  startPoint: string;
  /** Initial branch OID, used to avoid deleting commits made before rollback. */
  initialCommit?: string;
  /** Remote-tracking branch configured as upstream when one was requested. */
  upstream?: string;
  /**
   * True when the requested branch was already checked out in another
   * registered worktree and that checkout is returned for entry instead of
   * creating a managed one. Pi never owns, rolls back, or removes it.
   */
  existingCheckout?: boolean;
  setupRan: boolean;
};
export type ManagedWorktree = Pick<
  CreatedWebWorktree,
  "path" | "repoRoot" | "name" | "branch" | "branchCreated"
>;

export const WORKTREE_SETUP_TIMEOUT_MS = 5 * 60_000;

export function runWorktreeSetup(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = WORKTREE_SETUP_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolveSetup, rejectSetup) => {
    const detached = process.platform !== "win32";
    const child = spawn(command, args, { cwd, stdio: "inherit", detached });
    let timedOut = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (detached && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // The process may have exited between the timeout and termination.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      forceTimer = setTimeout(() => kill("SIGKILL"), 1_000);
    }, timeoutMs);
    const forceKillTimedOutGroup = () => {
      if (!timedOut || !forceTimer) return;
      clearTimeout(forceTimer);
      forceTimer = undefined;
      kill("SIGKILL");
    };
    child.once("error", (error) => {
      clearTimeout(timer);
      forceKillTimedOutGroup();
      rejectSetup(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      forceKillTimedOutGroup();
      if (timedOut)
        rejectSetup(new Error(`setup.sh timed out after ${timeoutMs}ms`));
      else if (code === 0) resolveSetup();
      else
        rejectSetup(
          new Error(
            `setup.sh exited with code ${code ?? `signal ${signal ?? "unknown"}`}`,
          ),
        );
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Read the newest ownership marker inherited by the selected session branch. */
export function managedWorktreeFromEntries(
  entries: readonly unknown[],
): ManagedWorktree | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== WORKTREE_SESSION_ENTRY ||
      !isRecord(entry.data)
    )
      continue;
    if (entry.data.managed === false) return undefined;
    const { path, repoRoot, branch } = entry.data;
    if (
      typeof path === "string" &&
      typeof repoRoot === "string" &&
      typeof branch === "string"
    ) {
      const name =
        typeof entry.data.name === "string" ? entry.data.name : basename(path);
      const branchCreated =
        typeof entry.data.branchCreated === "boolean"
          ? entry.data.branchCreated
          : name === branch;
      return { path, repoRoot, name, branch, branchCreated };
    }
  }
  return undefined;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function samePath(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right);
}

/** Compare all normalized fields that identify one managed checkout. */
export function sameManagedWorktreeIdentity(
  left: ManagedWorktree,
  right: ManagedWorktree,
): boolean {
  return (
    left.name === right.name &&
    left.branch === right.branch &&
    samePath(left.path, right.path) &&
    samePath(left.repoRoot, right.repoRoot)
  );
}

/** Retain Pi's branch cleanup ownership when another session reuses its checkout. */
export function inheritManagedBranchOwnership<T extends ManagedWorktree>(
  worktree: T,
  existing: Iterable<ManagedWorktree | undefined>,
): T {
  if (worktree.branchCreated) return worktree;
  for (const candidate of existing) {
    if (
      candidate?.branchCreated === true &&
      sameManagedWorktreeIdentity(candidate, worktree)
    ) {
      return { ...worktree, branchCreated: true };
    }
  }
  return worktree;
}

function pathIsWithin(path: string, root: string): boolean {
  const relation = relative(canonicalPath(root), canonicalPath(path));
  return (
    relation === "" ||
    (relation !== ".." &&
      !relation.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
      !isAbsolute(relation))
  );
}

function primaryRepositoryGitDir(cwd: string): string {
  return realpathSync(
    resolve(
      cwd,
      gitOutput(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
    ),
  );
}

function parseRegisteredWorktrees(
  cwd: string,
): Array<{ path: string; head?: string; branch?: string; detached: boolean }> {
  ensureSupportedGit();
  const records: Array<{
    path: string;
    head?: string;
    branch?: string;
    detached: boolean;
  }> = [];
  let current:
    | { path: string; head?: string; branch?: string; detached: boolean }
    | undefined;
  const result = spawnGit(["-C", cwd, "worktree", "list", "--porcelain", "-z"]);
  if (result.status !== 0)
    throw new Error(
      result.stderr?.trim() ||
        result.error?.message ||
        "git worktree list failed",
    );
  for (const field of (result.stdout ?? "").split("\0")) {
    if (!field) {
      if (current) records.push(current);
      current = undefined;
      continue;
    }
    const separator = field.indexOf(" ");
    const key = separator < 0 ? field : field.slice(0, separator);
    const value = separator < 0 ? "" : field.slice(separator + 1);
    if (key === "worktree") {
      if (current) records.push(current);
      current = { path: value, detached: false };
    } else if (current && key === "HEAD") current.head = value;
    else if (current && key === "branch") current.branch = value;
    else if (current && key === "detached") current.detached = true;
  }
  if (current) records.push(current);
  return records;
}

function primaryRepositoryRoot(cwd: string): string {
  const primary = parseRegisteredWorktrees(cwd)[0];
  if (!primary)
    throw new Error("Git repository has no registered primary worktree");
  return realpathSync(primary.path);
}

type ResolvedStartPoint = { value: string; commit: string; upstream?: string };

function revParseCommitOrNull(cwd: string, ref: string): string | undefined {
  const result = spawnGit([
    "-C",
    cwd,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (result.status !== 0) return undefined;
  const commit = (result.stdout ?? "").trim().toLowerCase();
  return /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
}

/** Ordered candidate refs for basing newly created branches on the default branch. */
export function defaultStartPointRefs(
  remoteDefaultBranch: string | undefined,
): string[] {
  return [remoteDefaultBranch, "refs/heads/main", "refs/heads/master"].filter(
    (ref): ref is string => Boolean(ref),
  );
}

function remoteDefaultBranch(repoRoot: string): string | undefined {
  const symbolic = spawnGit([
    "-C",
    repoRoot,
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (symbolic.status !== 0) return undefined;
  const target = (symbolic.stdout ?? "").trim();
  if (!target.startsWith("refs/remotes/") || target.endsWith("/HEAD"))
    return undefined;
  return target.slice("refs/remotes/".length);
}

/**
 * Resolve where a newly created branch starts when no start point was
 * requested: the remote default branch (origin/HEAD), then local main, then
 * local master. Repositories without a resolvable default branch fall back
 * to the primary checkout's HEAD.
 */
export function resolveDefaultStartPoint(repoRoot: string): {
  value: string;
  commit: string;
} {
  for (const ref of defaultStartPointRefs(remoteDefaultBranch(repoRoot))) {
    const commit = revParseCommitOrNull(repoRoot, ref);
    if (commit) {
      const value = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : ref;
      return { value, commit };
    }
  }
  const head = gitOutput(repoRoot, [
    "rev-parse",
    "--verify",
    "HEAD^{commit}",
  ]).toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(head))
    throw new Error(`Invalid default start point HEAD: ${head}`);
  return { value: head, commit: head };
}

function localBranchExists(cwd: string, branch: string): boolean {
  const result = spawnGit([
    "-C",
    cwd,
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(
    result.stderr?.trim() ||
      result.error?.message ||
      `Could not inspect local branch ${branch}`,
  );
}

function resolveStartPoint(cwd: string, input: string): ResolvedStartPoint {
  const value = input.trim();
  if (!value) throw new Error("Missing worktree start point");
  if (value.includes("\0"))
    throw new Error("Worktree start point contains a NUL byte");
  if (value.startsWith("-"))
    throw new Error(`Invalid worktree start point: ${value}`);
  let commit: string;
  try {
    commit = gitOutput(cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${value}^{commit}`,
    ]).toLowerCase();
  } catch (error) {
    throw new Error(
      `Worktree start point does not resolve to a commit: ${value} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit))
    throw new Error(
      `Worktree start point resolved to an invalid commit: ${value}`,
    );

  const symbolic = spawnGit([
    "-C",
    cwd,
    "rev-parse",
    "--symbolic-full-name",
    "--verify",
    "--end-of-options",
    value,
  ]);
  const fullRef = symbolic.status === 0 ? (symbolic.stdout?.trim() ?? "") : "";
  const remoteMatch = fullRef.match(/^refs\/remotes\/([^/]+)\/(.+)$/);
  const upstream =
    remoteMatch && remoteMatch[2] !== "HEAD"
      ? `${remoteMatch[1]}/${remoteMatch[2]}`
      : undefined;
  return { value, commit, upstream };
}

function checkedOutBranchPath(cwd: string, branch: string): string | undefined {
  const fullRef = `refs/heads/${branch}`;
  return parseRegisteredWorktrees(cwd).find((entry) => entry.branch === fullRef)
    ?.path;
}

/** Resolve and validate an existing worktree without changing its checkout or branch. */
export function inspectExistingWorktree(
  currentCwd: string,
  requestedPath: string,
): ExistingWebWorktree {
  ensureSupportedGit();
  let path: string;
  try {
    path = realpathSync(requestedPath);
  } catch (error) {
    throw new Error(
      `Existing worktree path does not exist: ${requestedPath} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!statSync(path).isDirectory())
    throw new Error(`Existing worktree path is not a directory: ${path}`);

  let currentGitDir: string;
  let targetGitDir: string;
  try {
    currentGitDir = primaryRepositoryGitDir(currentCwd);
  } catch (error) {
    throw new Error(
      `Current CWD is not in a Git repository: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    targetGitDir = primaryRepositoryGitDir(path);
  } catch (error) {
    throw new Error(
      `Target is not a Git worktree: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (currentGitDir !== targetGitDir)
    throw new Error(
      "Target worktree belongs to a different primary repository",
    );

  const registered = parseRegisteredWorktrees(currentCwd).find((entry) => {
    try {
      return realpathSync(entry.path) === path;
    } catch {
      return false;
    }
  });
  if (!registered)
    throw new Error(`Target is not a registered Git worktree: ${path}`);
  let ref: WorktreeRef;
  if (registered.branch?.startsWith("refs/heads/")) {
    ref = {
      kind: "branch",
      value: registered.branch.slice("refs/heads/".length),
    };
  } else if (
    registered.detached &&
    registered.head &&
    /^[0-9a-fA-F]{40,64}$/.test(registered.head)
  ) {
    ref = { kind: "detached", value: registered.head.toLowerCase() };
  } else {
    throw new Error(
      `Target worktree has no valid checked-out branch or detached HEAD: ${path}`,
    );
  }
  const repoRoot = primaryRepositoryRoot(currentCwd);
  return { path, repoRoot, ref };
}

/** Read the checked-out branch or detached commit without modifying the worktree. */
export function currentWorktreeRef(cwd: string): WorktreeRef {
  const symbolic = spawnGit([
    "-C",
    cwd,
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  if (symbolic.status === 0 && symbolic.stdout.trim())
    return { kind: "branch", value: symbolic.stdout.trim() };
  const head = gitOutput(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!/^[0-9a-fA-F]{40,64}$/.test(head))
    throw new Error(`Invalid detached HEAD: ${head}`);
  return { kind: "detached", value: head.toLowerCase() };
}

export type CheckoutWebBranchOptions = { startPoint?: string };
export type CheckedOutWebBranch = {
  branch: string;
  branchCreated: boolean;
  startPoint: string;
  initialCommit: string;
  upstream?: string;
};

/**
 * Switch an existing checkout before starting a non-worktree web session.
 * The checkout must be clean so branch selection cannot silently carry local
 * changes into another branch. Missing local branches require an explicit
 * start point, which the browser supplies for remote-tracking suggestions.
 */
export function checkoutRoot(cwd: string): string {
  return realpathSync(
    resolve(cwd, gitOutput(cwd, ["rev-parse", "--show-toplevel"])),
  );
}

/** Pi-owned worktrees must keep the branch recorded in their session metadata. */
export function isManagedWebWorktreeCheckout(cwd: string): boolean {
  const root = checkoutRoot(cwd);
  return samePath(
    dirname(root),
    join(primaryRepositoryRoot(cwd), ".pi", "worktrees"),
  );
}

export function checkoutWebBranch(
  cwd: string,
  requestedBranch: string,
  options: CheckoutWebBranchOptions = {},
): CheckedOutWebBranch {
  ensureSupportedGit();
  const branch = validateLocalBranchName(requestedBranch);
  gitOutput(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const explicitStart =
    options.startPoint === undefined
      ? undefined
      : resolveStartPoint(cwd, options.startPoint);
  const branchExists = localBranchExists(cwd, branch);
  if (branchExists && explicitStart) {
    throw new Error(
      `Local branch ${branch} already exists; omit the start point to reuse it without moving it`,
    );
  }

  const current = currentWorktreeRef(cwd);
  if (current.kind === "branch" && current.value === branch) {
    return {
      branch,
      branchCreated: false,
      startPoint: `refs/heads/${branch}`,
      initialCommit: gitOutput(cwd, [
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]).toLowerCase(),
    };
  }

  const dirty = gitOutput(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (dirty) {
    throw new Error(
      "Cannot switch checkout branches while it has uncommitted or untracked changes",
    );
  }

  if (branchExists) {
    const checkedOutAt = checkedOutBranchPath(cwd, branch);
    if (checkedOutAt && !samePath(checkedOutAt, cwd)) {
      throw new Error(
        `Local branch ${branch} is already checked out at ${checkedOutAt}`,
      );
    }
    gitOutput(cwd, ["switch", branch]);
    return {
      branch,
      branchCreated: false,
      startPoint: `refs/heads/${branch}`,
      initialCommit: gitOutput(cwd, [
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]).toLowerCase(),
    };
  }

  if (!explicitStart) {
    throw new Error(
      `Local branch ${branch} does not exist; choose a listed branch or remote-tracking branch`,
    );
  }

  let branchCreated = false;
  try {
    gitOutput(cwd, ["branch", branch, explicitStart.commit]);
    branchCreated = true;
    if (explicitStart.upstream) {
      gitOutput(cwd, [
        "branch",
        `--set-upstream-to=${explicitStart.upstream}`,
        branch,
      ]);
    }
    gitOutput(cwd, ["switch", branch]);
  } catch (error) {
    const cleanupErrors: string[] = [];
    if (branchCreated) {
      try {
        const actual = currentWorktreeRef(cwd);
        if (actual.kind !== "branch" || actual.value !== branch) {
          gitOutput(cwd, [
            "update-ref",
            "-d",
            `refs/heads/${branch}`,
            explicitStart.commit,
          ]);
        }
      } catch (cleanupError) {
        cleanupErrors.push(
          `could not remove created branch ${branch}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      cleanupErrors.length > 0
        ? `${message}; ${cleanupErrors.join("; ")}`
        : message,
    );
  }
  return {
    branch,
    branchCreated: true,
    startPoint: explicitStart.value,
    initialCommit: explicitStart.commit,
    upstream: explicitStart.upstream,
  };
}

/** Restore the prior ref after a selected-checkout session fails to start. */
export function rollbackWebBranchCheckout(
  cwd: string,
  previous: WorktreeRef,
  selected: CheckedOutWebBranch,
): void {
  const current = currentWorktreeRef(cwd);
  if (current.kind !== "branch" || current.value !== selected.branch) {
    throw new Error(
      `Refusing to restore checkout because it is now on ${current.kind} ${current.value}`,
    );
  }
  const dirty = gitOutput(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (dirty)
    throw new Error("Refusing to restore checkout because it now has local changes");
  const selectedHead = gitOutput(cwd, [
    "rev-parse",
    "--verify",
    "HEAD^{commit}",
  ]).toLowerCase();
  if (selected.branchCreated && selectedHead !== selected.initialCommit) {
    throw new Error(
      `Refusing to restore checkout because branch ${selected.branch} advanced`,
    );
  }
  if (previous.kind === "branch") gitOutput(cwd, ["switch", previous.value]);
  else gitOutput(cwd, ["switch", "--detach", previous.value]);
  if (selected.branchCreated) {
    gitOutput(cwd, [
      "update-ref",
      "-d",
      `refs/heads/${selected.branch}`,
      selected.initialCommit,
    ]);
    if (selected.upstream) {
      const config = spawnGit([
        "-C",
        cwd,
        "config",
        "--remove-section",
        `branch.${selected.branch}`,
      ]);
      // Git exits 5 when the section is already absent, which is also a fully
      // restored state. Surface every other failure so callers can report the
      // incomplete rollback.
      if (config.status !== 0 && config.status !== 5) {
        throw new Error(
          config.stderr?.trim() ||
            config.error?.message ||
            `Could not remove branch config for ${selected.branch}`,
        );
      }
    }
  }
}

const MAX_SESSION_HEADER_BYTES = 64 * 1024;

function readSessionHeader(file: string): unknown {
  const descriptor = openSync(file, "r");
  try {
    // Read one extra byte so an unterminated oversized header is rejected without
    // loading the transcript that follows it.
    const buffer = Buffer.allocUnsafe(MAX_SESSION_HEADER_BYTES + 1);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline < 0 && bytesRead > MAX_SESSION_HEADER_BYTES) return undefined;
    const end = newline >= 0 && newline < bytesRead ? newline : bytesRead;
    if (end === 0) return undefined;
    const line = buffer.subarray(0, end).toString("utf8").replace(/\r$/, "");
    return JSON.parse(line) as unknown;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Conservatively detect another persisted conversation rooted in this worktree.
 * A worktree is removed only when its final saved session is deleted.
 */
export function hasOtherSessionInWorktree(
  sessionsRoot: string,
  currentSessionFile: string,
  worktreePath: string,
): boolean {
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const directory = stack.pop();
    if (!directory) continue;
    let entries: Array<{
      name: string;
      isDirectory(): boolean;
      isFile(): boolean;
    }>;
    try {
      entries = readdirSync(directory, { withFileTypes: true }) as Array<{
        name: string;
        isDirectory(): boolean;
        isFile(): boolean;
      }>;
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".jsonl") ||
        samePath(file, currentSessionFile)
      )
        continue;
      try {
        const header = readSessionHeader(file);
        if (
          isRecord(header) &&
          typeof header.cwd === "string" &&
          pathIsWithin(header.cwd, worktreePath)
        )
          return true;
      } catch {
        // An unreadable or malformed unrelated session is not evidence that it
        // owns this worktree. Normal session deletion handles that file itself.
      }
    }
  }
  return false;
}

function verifiedManagedWorktreeLocation(
  worktree: ManagedWorktree,
): ManagedWorktree {
  ensureSupportedGit();
  const name = validateWorktreeName(worktree.name);
  const branch = validateLocalBranchName(worktree.branch);
  if (basename(worktree.path) !== name)
    throw new Error(
      "Refusing to remove a worktree whose path and directory-name marker disagree",
    );
  const repoRoot = realpathSync(worktree.repoRoot);
  let managedRoot = join(repoRoot, ".pi", "worktrees");
  try {
    managedRoot = realpathSync(managedRoot);
  } catch {
    managedRoot = resolve(managedRoot);
  }
  const path = realpathSync(worktree.path);
  if (dirname(path) !== managedRoot)
    throw new Error(`Refusing to remove worktree outside ${managedRoot}`);
  const commonDir = resolve(
    gitOutput(path, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
  );
  const primaryGitDir = resolve(
    gitOutput(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
  );
  if (!samePath(commonDir, primaryGitDir))
    throw new Error(
      "Refusing to remove a worktree owned by another repository",
    );
  const topLevel = gitOutput(path, ["rev-parse", "--show-toplevel"]);
  if (!samePath(topLevel, path))
    throw new Error(
      "Refusing to remove a worktree whose Git root differs from its ownership marker",
    );
  return {
    path,
    repoRoot,
    name,
    branch,
    branchCreated: worktree.branchCreated === true,
  };
}

function verifiedManagedWorktree(worktree: ManagedWorktree): ManagedWorktree {
  const verified = verifiedManagedWorktreeLocation(worktree);
  const actualRef = currentWorktreeRef(verified.path);
  if (actualRef.kind !== "branch" || actualRef.value !== verified.branch) {
    throw new Error(
      `Refusing to remove a worktree whose checked-out branch differs from its ownership marker (${verified.branch})`,
    );
  }
  return verified;
}

async function verifiedManagedWorktreeAsync(
  worktree: ManagedWorktree,
): Promise<ManagedWorktree> {
  // Yield before starting any child process so callers never synchronously block
  // the server event loop while entering the asynchronous cleanup path.
  await Promise.resolve();
  await ensureSupportedGitAsync();
  const name = validateWorktreeName(worktree.name);
  const branch = await validateLocalBranchNameAsync(worktree.branch);
  if (basename(worktree.path) !== name)
    throw new Error(
      "Refusing to remove a worktree whose path and directory-name marker disagree",
    );
  const repoRoot = realpathSync(worktree.repoRoot);
  let managedRoot = join(repoRoot, ".pi", "worktrees");
  try {
    managedRoot = realpathSync(managedRoot);
  } catch {
    managedRoot = resolve(managedRoot);
  }
  const path = realpathSync(worktree.path);
  if (dirname(path) !== managedRoot)
    throw new Error(`Refusing to remove worktree outside ${managedRoot}`);
  const [commonDirOutput, primaryGitDirOutput, symbolic] = await Promise.all([
    gitOutputAsync(path, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
    gitOutputAsync(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
    spawnGitAsync(["-C", path, "symbolic-ref", "--quiet", "--short", "HEAD"]),
  ]);
  if (!samePath(resolve(commonDirOutput), resolve(primaryGitDirOutput))) {
    throw new Error(
      "Refusing to remove a worktree owned by another repository",
    );
  }
  const topLevel = await gitOutputAsync(path, ["rev-parse", "--show-toplevel"]);
  if (!samePath(topLevel, path))
    throw new Error(
      "Refusing to remove a worktree whose Git root differs from its ownership marker",
    );
  if (symbolic.status !== 0 || symbolic.stdout !== branch) {
    throw new Error(
      `Refusing to remove a worktree whose checked-out branch differs from its ownership marker (${branch})`,
    );
  }
  return {
    path,
    repoRoot,
    name,
    branch,
    branchCreated: worktree.branchCreated === true,
  };
}

/** Remove a verified Pi-managed checkout, deleting only a branch created by Pi. */
export function removeManagedWorktree(worktree: ManagedWorktree): {
  branchWarning?: string;
} {
  const verified = verifiedManagedWorktree(worktree);
  gitOutput(verified.repoRoot, [
    "worktree",
    "remove",
    "--force",
    verified.path,
  ]);
  if (!verified.branchCreated) return {};
  try {
    gitOutput(verified.repoRoot, ["branch", "-D", verified.branch]);
    return {};
  } catch (error) {
    return {
      branchWarning: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Remove a managed checkout without blocking the web server event loop. */
export async function removeManagedWorktreeAsync(
  worktree: ManagedWorktree,
): Promise<{ branchWarning?: string }> {
  const verified = await verifiedManagedWorktreeAsync(worktree);
  await gitOutputAsync(verified.repoRoot, [
    "worktree",
    "remove",
    "--force",
    verified.path,
  ]);
  if (!verified.branchCreated) return {};
  try {
    await gitOutputAsync(verified.repoRoot, ["branch", "-D", verified.branch]);
    return {};
  } catch (error) {
    return {
      branchWarning: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Remove an operation-owned checkout and only the local branch created with it. */
export function rollbackWebWorktree(worktree: CreatedWebWorktree): void {
  if (worktree.existingCheckout)
    throw new Error(
      "Refusing to roll back a checkout entered because its branch was already checked out elsewhere",
    );
  const verified = verifiedManagedWorktreeLocation(worktree);
  const dirty = gitOutput(verified.path, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (dirty)
    throw new Error(
      `Refusing to roll back managed worktree with uncommitted or untracked changes: ${verified.path}`,
    );
  const branchAdvanced =
    verified.branchCreated &&
    worktree.initialCommit !== undefined &&
    gitOutput(verified.repoRoot, [
      "rev-parse",
      "--verify",
      `refs/heads/${verified.branch}^{commit}`,
    ]).toLowerCase() !== worktree.initialCommit;
  gitOutput(verified.repoRoot, ["worktree", "remove", verified.path]);
  if (verified.branchCreated && !branchAdvanced) {
    if (worktree.initialCommit) {
      // Delete only if the branch still points at the commit we created. update-ref's
      // expected-old check closes the race between verification and deletion.
      gitOutput(verified.repoRoot, [
        "update-ref",
        "-d",
        `refs/heads/${verified.branch}`,
        worktree.initialCommit,
      ]);
    } else {
      gitOutput(verified.repoRoot, ["branch", "-D", verified.branch]);
    }
  }
}

/** Create or reuse a local branch in a managed worktree directory. */
export async function createWebWorktree(
  cwd: string,
  requestedName: string,
  options: CreateWebWorktreeOptions = {},
): Promise<CreatedWebWorktree> {
  ensureSupportedGit();
  const name = validateWorktreeName(requestedName);
  const requestedBranch = options.branch?.trim();
  const branch = validateLocalBranchName(requestedBranch || name);
  gitOutput(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const repoRoot = primaryRepositoryRoot(cwd);
  const path = join(repoRoot, ".pi", "worktrees", name);
  let pathExists = false;
  try {
    lstatSync(path);
    pathExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `Could not inspect worktree path ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (pathExists) {
    if (options.startPoint !== undefined) {
      throw new Error(
        `Worktree ${path} already exists; omit the start point to reuse its current HEAD`,
      );
    }
    let existing: ExistingWebWorktree;
    try {
      existing = inspectExistingWorktree(repoRoot, path);
    } catch (error) {
      throw new Error(
        `Worktree path already exists but cannot be reused: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (existing.ref.kind !== "branch")
      throw new Error(
        `Existing worktree at ${path} is detached; check out a branch before reusing it`,
      );
    if (requestedBranch && existing.ref.value !== branch) {
      throw new Error(
        `Existing worktree at ${path} has branch ${existing.ref.value}, not requested branch ${branch}`,
      );
    }
    const existingBranch = validateLocalBranchName(existing.ref.value);
    const head = gitOutput(existing.path, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]).toLowerCase();
    return {
      path: existing.path,
      repoRoot,
      name,
      branch: existingBranch,
      // Reuse does not prove this request created the branch. Preserve it when
      // the final session eventually removes the managed checkout.
      branchCreated: false,
      startPoint: `refs/heads/${existingBranch}`,
      initialCommit: head,
      setupRan: false,
    };
  }

  const explicitStart =
    options.startPoint === undefined
      ? undefined
      : resolveStartPoint(repoRoot, options.startPoint);
  const branchExists = localBranchExists(repoRoot, branch);
  if (branchExists) {
    if (explicitStart)
      throw new Error(
        `Local branch ${branch} already exists; omit --start-point to reuse it without moving it`,
      );
    const checkedOutAt = checkedOutBranchPath(repoRoot, branch);
    if (checkedOutAt) {
      // The branch already lives in another registered worktree (possibly the
      // primary checkout). Enter that checkout instead of creating a duplicate;
      // it is never owned, rolled back, or removed by Pi.
      const existing = inspectExistingWorktree(repoRoot, checkedOutAt);
      if (existing.ref.kind !== "branch" || existing.ref.value !== branch) {
        throw new Error(
          `Local branch ${branch} is checked out at ${existing.path} but could not be entered safely`,
        );
      }
      const head = gitOutput(existing.path, [
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]).toLowerCase();
      return {
        path: existing.path,
        repoRoot,
        name,
        branch,
        branchCreated: false,
        startPoint: `refs/heads/${branch}`,
        initialCommit: head,
        setupRan: false,
        existingCheckout: true,
      };
    }
  }
  const defaultStart =
    branchExists || explicitStart
      ? undefined
      : resolveDefaultStartPoint(repoRoot);
  const branchStart = branchExists
    ? gitOutput(repoRoot, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `refs/heads/${branch}^{commit}`,
      ]).toLowerCase()
    : (explicitStart?.commit ?? defaultStart?.commit);
  if (!branchStart)
    throw new Error("Could not resolve a start point for the new branch");
  const startPoint = branchExists
    ? `refs/heads/${branch}`
    : (explicitStart?.value ?? defaultStart?.value ?? branchStart);
  const worktree: CreatedWebWorktree = {
    path,
    repoRoot,
    name,
    branch,
    branchCreated: !branchExists,
    startPoint,
    initialCommit: branchStart,
    upstream: !branchExists ? explicitStart?.upstream : undefined,
    setupRan: false,
  };

  mkdirSync(dirname(path), { recursive: true });
  let branchProvisioned = false;
  try {
    if (!branchExists) {
      // Create from the already-resolved OID so a moving ref cannot change the
      // checked-out commit between validation and mutation.
      gitOutput(repoRoot, ["branch", branch, branchStart]);
      branchProvisioned = true;
      if (explicitStart?.upstream) {
        gitOutput(repoRoot, [
          "branch",
          `--set-upstream-to=${explicitStart.upstream}`,
          branch,
        ]);
      }
    }
    gitOutput(repoRoot, ["worktree", "add", path, branch]);
  } catch (error) {
    const cleanupErrors: string[] = [];
    let registered: boolean | undefined;
    try {
      registered = parseRegisteredWorktrees(repoRoot).some((entry) =>
        samePath(entry.path, path),
      );
    } catch (inspectionError) {
      cleanupErrors.push(
        `could not inspect partial worktree registration: ${inspectionError instanceof Error ? inspectionError.message : String(inspectionError)}`,
      );
    }
    // A competing Pi process can register the same path after our preflight
    // checks. A registration observed after a failed add therefore has ambiguous
    // ownership and must be retained rather than removing another session's worktree.
    if (registered)
      cleanupErrors.push(
        `worktree registration retained because ownership is ambiguous: ${path}`,
      );
    if (registered === false && branchProvisioned) {
      try {
        gitOutput(repoRoot, ["branch", "-D", branch]);
      } catch (cleanupError) {
        cleanupErrors.push(
          `could not remove created branch ${branch}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      cleanupErrors.length > 0
        ? `${message}; ${cleanupErrors.join("; ")}`
        : message,
    );
  }
  try {
    const actualRef = currentWorktreeRef(path);
    if (actualRef.kind !== "branch" || actualRef.value !== branch) {
      throw new Error(
        `Created worktree checked out ${actualRef.kind} ${actualRef.value}, expected branch ${branch}`,
      );
    }
    const actualHead = gitOutput(path, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]).toLowerCase();
    if (actualHead !== branchStart)
      throw new Error(
        `Created worktree HEAD ${actualHead} does not match requested start ${branchStart}`,
      );
    if (explicitStart?.upstream && !branchExists) {
      const upstreamResult = spawnGit([
        "-C",
        path,
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        "@{upstream}",
      ]);
      const actualUpstream =
        upstreamResult.status === 0
          ? (upstreamResult.stdout?.trim() ?? "")
          : "";
      if (actualUpstream !== explicitStart.upstream) {
        throw new Error(
          `Created branch upstream ${actualUpstream || "none"} does not match ${explicitStart.upstream}`,
        );
      }
    }
  } catch (error) {
    try {
      rollbackWebWorktree(worktree);
    } catch (rollbackError) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; worktree rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
      );
    }
    throw error;
  }

  const setup = join(repoRoot, ".pi", "worktrees", "setup.sh");
  let setupInfo: ReturnType<typeof statSync> | undefined;
  try {
    setupInfo = statSync(setup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; worktree retained at ${path} for inspection`,
      );
    }
  }
  if (setupInfo?.isFile()) {
    try {
      let executable = false;
      try {
        if (process.platform !== "win32") accessSync(setup, constants.X_OK);
        executable = process.platform !== "win32";
      } catch {
        // A mode bit alone is insufficient when this process lacks that group.
      }
      const [command, ...args] = executable ? [setup] : ["sh", setup];
      if (!command) throw new Error("setup command unexpectedly empty");
      await runWorktreeSetup(command, args, path);
      worktree.setupRan = true;
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; worktree retained at ${path} for inspection`,
      );
    }
  }
  return worktree;
}
