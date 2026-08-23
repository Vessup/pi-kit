import * as React from "react";
import type { CreateSessionRequest } from "../../protocol";
import {
  type BranchSuggestions,
  listBranchSuggestions,
  listDirectorySuggestions,
} from "../api";
import {
  AutocompleteInput,
  type AutocompleteSuggestion,
} from "./autocomplete-input";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";

/** Turn a branch name such as owner/topic into one safe worktree path segment. */
export function worktreeNameFromBranch(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

export function buildNewSessionRequest(value: {
  repository: string;
  name: string;
  worktreeEnabled: boolean;
  branch: string;
  branchStartPoint?: string;
  worktreeName: string;
}): CreateSessionRequest {
  const cwd = value.repository.trim();
  const branch = value.branch.trim();
  const name = value.name.trim() || undefined;
  if (!value.worktreeEnabled) {
    return {
      cwd,
      name,
      checkoutBranch: branch || undefined,
      checkoutStartPoint: branch ? value.branchStartPoint : undefined,
    };
  }
  const worktreeName =
    value.worktreeName.trim() || worktreeNameFromBranch(branch);
  if (!worktreeName)
    throw new Error("Specify a worktree branch or worktree name");
  return {
    cwd,
    name,
    worktreeName,
    worktreeBranch: branch || undefined,
    worktreeStartPoint: branch ? value.branchStartPoint : undefined,
  };
}

export function NewSessionDialog({
  open,
  initialRepository,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  initialRepository?: string;
  onOpenChange: (open: boolean) => void;
  onCreate: (value: CreateSessionRequest) => Promise<void>;
}) {
  const [repository, setRepository] = React.useState("");
  const [repositorySuggestions, setRepositorySuggestions] = React.useState<
    AutocompleteSuggestion[]
  >([]);
  const [branch, setBranch] = React.useState("");
  const [branchSuggestions, setBranchSuggestions] =
    React.useState<BranchSuggestions>({ local: [], remote: [] });
  const [worktreeEnabled, setWorktreeEnabled] = React.useState(false);
  const [worktreeName, setWorktreeName] = React.useState("");
  const [worktreeNameEdited, setWorktreeNameEdited] = React.useState(false);
  const [name, setName] = React.useState("");
  const [nameEdited, setNameEdited] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [createError, setCreateError] = React.useState<string | null>(null);
  const repositoryListId = React.useId();
  React.useEffect(() => {
    if (!open) return;
    setRepository(initialRepository?.trim() || "~/");
    setRepositorySuggestions([]);
    setBranch("");
    setBranchSuggestions({ local: [], remote: [] });
    setWorktreeEnabled(false);
    setWorktreeName("");
    setWorktreeNameEdited(false);
    setName("");
    setNameEdited(false);
    setBusy(false);
    setCreateError(null);
  }, [initialRepository, open]);
  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const handle = window.setTimeout(() => {
      void listDirectorySuggestions(repository)
        .then((directories) => {
          if (!cancelled)
            setRepositorySuggestions(
              directories.map((directory) => ({ value: directory })),
            );
        })
        .catch(() => {
          if (!cancelled) setRepositorySuggestions([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [open, repository]);
  const repositoryQuery = repository.trim();
  React.useEffect(() => {
    if (!open || !repositoryQuery) return;
    let cancelled = false;
    const handle = window.setTimeout(() => {
      void listBranchSuggestions(repositoryQuery)
        .then((branches) => {
          if (!cancelled) setBranchSuggestions(branches);
        })
        .catch(() => {
          if (!cancelled) setBranchSuggestions({ local: [], remote: [] });
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [open, repositoryQuery]);
  const branchSuggestionsForInput = React.useMemo<AutocompleteSuggestion[]>(
    () => [
      ...branchSuggestions.local.map((value) => ({ value, label: "local" })),
      ...branchSuggestions.remote.map((value) => ({ value, label: "remote" })),
    ],
    [branchSuggestions],
  );
  const trimmedBranch = branch.trim();
  // A branch that matches a remote-tracking ref selects it: the local branch
  // is derived by stripping the remote prefix, and the remote ref becomes the
  // start point so the new branch tracks it.
  const remoteBranch = branchSuggestions.remote.find(
    (candidate) => candidate === trimmedBranch,
  );
  const localBranch = remoteBranch
    ? remoteBranch.slice(remoteBranch.indexOf("/") + 1)
    : trimmedBranch;
  const startPoint =
    remoteBranch && !branchSuggestions.local.includes(localBranch)
      ? remoteBranch
      : undefined;
  React.useEffect(() => {
    if (worktreeNameEdited) return;
    setWorktreeName(worktreeNameFromBranch(localBranch));
  }, [localBranch, worktreeNameEdited]);
  React.useEffect(() => {
    if (nameEdited) return;
    setName(
      worktreeEnabled
        ? worktreeName.trim()
        : worktreeNameFromBranch(localBranch),
    );
  }, [localBranch, nameEdited, worktreeEnabled, worktreeName]);
  const submit = async () => {
    if (busy || !repository.trim()) return;
    setBusy(true);
    setCreateError(null);
    try {
      await onCreate(
        buildNewSessionRequest({
          repository,
          name,
          worktreeEnabled,
          branch: localBranch,
          branchStartPoint: startPoint,
          worktreeName,
        }),
      );
      onOpenChange(false);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onKeyDown={(event) => {
            // Cmd+Enter / Ctrl+Enter submits from any field, including while
            // an autocomplete suggestion is highlighted (where plain Enter
            // accepts the suggestion instead).
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey
            ) {
              event.preventDefault();
              void submit();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New session</DialogTitle>
            <DialogDescription>
              Start in a repository checkout, or create a linked worktree for
              isolated branch work.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <AutocompleteInput
              id={`${repositoryListId}-input`}
              label="repository"
              value={repository}
              onChange={(value) => {
                setRepository(value);
                setCreateError(null);
              }}
              suggestions={repositorySuggestions}
              placeholder="~/path/to/repository"
              acceptSuffix="/"
              hint="Suggestions list directories under ~ and stop once a Git repository is selected."
            />
            <div className="flex items-center justify-between gap-4 rounded-md border border-zinc-800 bg-zinc-950/50 px-3 py-3">
              <div className="min-w-0">
                <p
                  id={`${repositoryListId}-worktree-label`}
                  className="text-sm font-medium text-zinc-200"
                >
                  Create linked worktree
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  Keep branch work isolated from the selected checkout.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={worktreeEnabled}
                aria-labelledby={`${repositoryListId}-worktree-label`}
                className={cn(
                  "relative h-6 w-11 shrink-0 rounded-full border transition-colors focus:outline-none focus:ring-2 focus:ring-sky-400/70",
                  worktreeEnabled
                    ? "border-sky-400 bg-sky-500"
                    : "border-zinc-700 bg-zinc-800",
                )}
                onClick={() => {
                  setWorktreeEnabled((enabled) => !enabled);
                  setCreateError(null);
                }}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute top-0.5 h-4.5 w-4.5 rounded-full bg-white shadow-sm transition-transform",
                    worktreeEnabled ? "translate-x-5" : "translate-x-0.5",
                  )}
                />
              </button>
            </div>
            <AutocompleteInput
              id={`${repositoryListId}-branch`}
              label={worktreeEnabled ? "worktree branch" : "checkout branch"}
              value={branch}
              onChange={(value) => {
                setBranch(value);
                setCreateError(null);
              }}
              suggestions={branchSuggestionsForInput}
              placeholder="Optional, e.g. main or origin/owner/topic"
              hint={
                worktreeEnabled
                  ? "Choosing a remote branch creates a local branch that tracks it in the linked worktree."
                  : "Leave blank to use the current checkout. Switching branches requires a clean checkout with no other active session."
              }
            />
            {worktreeEnabled && (
              <div className="space-y-2">
                <label
                  className="text-xs uppercase tracking-wider text-zinc-500"
                  htmlFor={`${repositoryListId}-worktree`}
                >
                  worktree name
                </label>
                <Input
                  id={`${repositoryListId}-worktree`}
                  value={worktreeName}
                  onChange={(event) => {
                    setWorktreeName(event.target.value);
                    setWorktreeNameEdited(true);
                    setCreateError(null);
                  }}
                  placeholder="Managed directory name"
                />
                <p className="text-xs text-zinc-500">
                  Generated from the branch; edit to override. Creates or reuses{" "}
                  <code>&lt;repo-root&gt;/.pi/worktrees/&lt;name&gt;</code>.
                </p>
              </div>
            )}
            <div className="space-y-2">
              <label
                className="text-xs uppercase tracking-wider text-zinc-500"
                htmlFor={`${repositoryListId}-session-name`}
              >
                session name
              </label>
              <Input
                id={`${repositoryListId}-session-name`}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameEdited(true);
                }}
                placeholder="Optional display name"
              />
              <p className="text-xs text-zinc-500">
                Generated from the {worktreeEnabled ? "worktree" : "branch"}
                {" name"}; edit to override.
              </p>
            </div>
            {createError && (
              <p
                role="alert"
                className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300"
              >
                {createError}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogClose>Cancel</DialogClose>
            <Button type="submit" disabled={busy || !repository.trim()}>
              {busy ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
