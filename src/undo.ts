import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { assertCleanWorkingTree, getAttemptBranchName } from "./git.js";
import { findLatestShiftDir, writeDualMorningReport } from "./report/index.js";
import { describeIssueForState } from "./report/model.js";
import { loadCheckpoint, saveCheckpoint } from "./state.js";
import type { FixedBranch, IssueItem, ShiftState } from "./types.js";

const GIT_TIMEOUT_MS = 30_000;

export interface UndoOptions {
  repoPath: string;
  runsDir?: string | undefined;
  target?: string | undefined;
  shiftId?: string | undefined;
  revert?: boolean | undefined;
}

export interface UndoReportPaths {
  markdownPath: string;
  htmlPath: string;
}

export interface UndoResult {
  branch: string;
  commitSha: string;
  issueId: string | undefined;
  action: "deleted_branch" | "reverted_commit";
  stateUpdated: boolean;
  report: UndoReportPaths | undefined;
  message: string;
}

interface GitOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

async function git(repoPath: string, args: string[]): Promise<GitOutput> {
  const result = await execa("git", args, {
    cwd: repoPath,
    reject: false,
    timeout: GIT_TIMEOUT_MS,
  });

  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.exitCode ?? null,
  };
}

async function gitOk(repoPath: string, args: string[]): Promise<string> {
  const result = await git(repoPath, args);
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  return result.stdout.trim();
}

function resolveRunDir(
  runsDir: string,
  shiftId: string | undefined,
): string | null {
  if (shiftId !== undefined) {
    const candidate = resolve(runsDir, shiftId);
    return existsSync(join(candidate, "state.json")) ? candidate : null;
  }
  return findLatestShiftDir(runsDir);
}

function findFixedBranch(
  state: ShiftState,
  target: string | undefined,
): FixedBranch | undefined {
  if (target === undefined || target.length === 0) {
    return state.fixedBranches[state.fixedBranches.length - 1];
  }

  const attempted = getAttemptBranchName(target);
  return state.fixedBranches.find(
    (fixed) =>
      fixed.branch === target ||
      fixed.issueId === target ||
      fixed.branch === attempted,
  );
}

function applyUndoToState(state: ShiftState, fixed: FixedBranch): ShiftState {
  const issues: IssueItem[] = state.issues.map((issue) =>
    issue.id === fixed.issueId && issue.status === "fixed"
      ? { ...issue, status: "pending" }
      : issue,
  );
  const next: ShiftState = {
    ...state,
    issues,
    fixedBranches: state.fixedBranches.filter(
      (entry) => entry.branch !== fixed.branch,
    ),
    updatedAt: new Date().toISOString(),
  };

  if (state.settlement !== undefined) {
    const finished = state.settlement.finished.filter(
      (entry) => entry.issueId !== fixed.issueId,
    );
    const notStarted = state.settlement.notStarted.some(
      (entry) => entry.issueId === fixed.issueId,
    )
      ? state.settlement.notStarted
      : [
          ...state.settlement.notStarted,
          {
            issueId: fixed.issueId,
            status: "pending",
            reason: "Undone by human",
          },
        ];
    next.settlement = { ...state.settlement, finished, notStarted };
  }

  return next;
}

export async function undoFix(options: UndoOptions): Promise<UndoResult> {
  const repoPath = resolve(options.repoPath);
  if (!existsSync(repoPath)) {
    throw new Error(`Repository not found: ${repoPath}`);
  }

  const runsDir =
    options.runsDir === undefined
      ? join(repoPath, "runs")
      : resolve(options.runsDir);
  const runDir = resolveRunDir(runsDir, options.shiftId);
  const state = runDir === null ? null : loadCheckpoint(runDir);
  const target = options.target?.trim();
  if (
    target !== undefined &&
    target.includes("/") &&
    !target.startsWith("sidecar/")
  ) {
    throw new Error(`Refusing to undo non-Sidecar branch: ${target}`);
  }
  const fixed =
    state === null
      ? undefined
      : findFixedBranch(state, target === "" ? undefined : target);
  const branch =
    fixed?.branch ??
    (target === undefined || target.length === 0
      ? undefined
      : target.startsWith("sidecar/")
        ? target
        : getAttemptBranchName(target));

  if (branch === undefined) {
    throw new Error(
      `No fixed Sidecar branch found${state === null ? " in a Sidecar run" : ` for ${state.shiftId}`}. Pass --branch <branch> or --issue <issueId>.`,
    );
  }

  if (!branch.startsWith("sidecar/")) {
    throw new Error(`Refusing to undo non-Sidecar branch: ${branch}`);
  }

  const issueId =
    fixed?.issueId ??
    (target !== undefined && !target.startsWith("sidecar/") ? target : undefined);
  const currentBranch = await gitOk(repoPath, [
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  const label =
    state !== null && fixed !== undefined
      ? describeIssueForState(state, fixed.issueId)
      : branch;

  let commitSha = fixed?.commitSha;
  if (commitSha === undefined) {
    const resolved = await git(repoPath, [
      "rev-parse",
      "--verify",
      `${branch}^{commit}`,
    ]);
    if (resolved.exitCode !== 0) {
      throw new Error(`Sidecar branch not found in git: ${branch}`);
    }
    commitSha = resolved.stdout.trim();
  }

  let action: UndoResult["action"];
  let message: string;

  if (options.revert === true) {
    const exists = await git(repoPath, [
      "cat-file",
      "-e",
      `${commitSha}^{commit}`,
    ]);
    if (exists.exitCode !== 0) {
      throw new Error(`Commit not found: ${commitSha}`);
    }
    await assertCleanWorkingTree(repoPath);
    const ancestor = await git(repoPath, [
      "merge-base",
      "--is-ancestor",
      commitSha,
      "HEAD",
    ]);
    if (ancestor.exitCode !== 0) {
      throw new Error(
        `Commit ${commitSha.slice(0, 12)} is not on ${currentBranch}. Run without --revert to delete the Sidecar branch instead.`,
      );
    }
    const reverted = await git(repoPath, [
      "revert",
      "--no-edit",
      commitSha,
    ]);
    if (reverted.exitCode !== 0) {
      throw new Error(
        `git revert failed: ${(reverted.stderr || reverted.stdout).trim()}`,
      );
    }
    action = "reverted_commit";
    message = `Reverted Sidecar commit ${commitSha.slice(0, 12)} on ${currentBranch} for ${label}.`;
  } else {
    const exists = await git(repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (exists.exitCode !== 0) {
      throw new Error(`Sidecar branch not found in git: ${branch}`);
    }
    if (currentBranch === branch) {
      throw new Error(
        `Cannot delete the branch you are currently on (${branch}). Switch to another branch first.`,
      );
    }
    await gitOk(repoPath, ["branch", "-D", branch]);
    action = "deleted_branch";
    message = `Deleted Sidecar branch ${branch} (${commitSha.slice(0, 12)}) for ${label}.`;
  }

  let stateUpdated = false;
  let report: UndoReportPaths | undefined;

  if (runDir !== null && state !== null && fixed !== undefined) {
    const saved = saveCheckpoint(runDir, applyUndoToState(state, fixed));
    report = writeDualMorningReport(runDir, saved);
    stateUpdated = true;
    message = `${message} Updated ${runDir} and regenerated the report.`;
  }

  return {
    branch,
    commitSha,
    issueId,
    action,
    stateUpdated,
    report,
    message,
  };
}
