import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { compareStrings } from "./compare.js";
import type { DiffFileStat, DiffStats } from "./types.js";

const GIT_TIMEOUT_MS = 30_000;

// Sidecar's own runtime artifacts (logs, checkpoints, reports, locks). They are
// written while a shift runs and must never block a fix attempt or end up in a
// fix commit.
const SIDECAR_RUNTIME_PREFIXES = [
  "runs/",
  ".sidecar/state/",
  ".sidecar/memory/",
  ".sidecar/logs/",
] as const;

export function isSidecarRuntimePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return SIDECAR_RUNTIME_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

export class GitCommandError extends Error {
  public readonly args: string[];
  public readonly exitCode: number | null;
  public readonly stderr: string;

  public constructor(args: string[], exitCode: number | null, stderr: string) {
    super(
      `git ${args.join(" ")} failed with exit code ${exitCode ?? "null"}: ${stderr.trim()}`,
    );
    this.name = "GitCommandError";
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export class DirtyWorkingTreeError extends Error {
  public readonly files: string[];

  public constructor(files: string[]) {
    super(
      `Refusing to modify a dirty working tree. Commit or stash these paths first: ${files.join(", ")}`,
    );
    this.name = "DirtyWorkingTreeError";
    this.files = files;
  }
}

export interface GitAttemptSnapshot {
  repoPath: string;
  issueId: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  untrackedBefore: string[];
}

export interface GitCommitInfo {
  sha: string;
  authorName: string;
  authorEmail: string;
  committerName: string;
  committerEmail: string;
  subject: string;
}

export interface CommitGuardInput {
  latestCommit: GitCommitInfo;
  consecutiveSidecarCommits: number;
  allowHumanHead?: boolean | undefined;
  maxSidecarCommits?: number | undefined;
}

export class CommitGuardError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CommitGuardError";
  }
}

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

async function runGit(
  repoPath: string,
  args: string[],
  allowFailure = false,
): Promise<GitResult> {
  const result = await execa("git", args, {
    cwd: repoPath,
    reject: false,
    timeout: GIT_TIMEOUT_MS,
  });

  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const exitCode = result.exitCode ?? null;

  if (result.timedOut) {
    throw new GitCommandError(args, exitCode, "git command timed out");
  }

  if (!allowFailure && exitCode !== 0) {
    throw new GitCommandError(args, exitCode, stderr || stdout);
  }

  return { stdout, stderr, exitCode };
}

function sanitizeIssueId(issueId: string): string {
  const sanitized = issueId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return sanitized.length > 0 ? sanitized : "issue";
}

export function getAttemptBranchName(issueId: string): string {
  return `sidecar/${sanitizeIssueId(issueId)}`;
}

export async function assertCleanWorkingTree(repoPath: string): Promise<void> {
  const { stdout } = await runGit(repoPath, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);

  const files = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !isSidecarRuntimePath(line.slice(3)));

  if (files.length > 0) {
    throw new DirtyWorkingTreeError(files);
  }
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  const { stdout } = await runGit(repoPath, [
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  const branch = stdout.trim();

  if (branch.length === 0 || branch === "HEAD") {
    throw new Error("Detached HEAD is not supported for Sidecar attempts");
  }

  return branch;
}

export async function assertNotDefaultBranch(
  repoPath: string,
  defaultBranch?: string | undefined,
): Promise<void> {
  const expected =
    defaultBranch?.trim() ||
    process.env.SIDECAR_DEFAULT_BRANCH?.trim() ||
    "main";
  const current = await getCurrentBranch(repoPath);

  if (current === expected || current === `origin/${expected}`) {
    throw new CommitGuardError(
      `Refusing to push Sidecar changes to the default branch (${expected})`,
    );
  }
}

export async function getHeadCommit(repoPath: string): Promise<string> {
  const { stdout } = await runGit(repoPath, ["rev-parse", "HEAD"]);
  return stdout.trim();
}

const COMMIT_FIELD_SEPARATOR = "\u001f";

function parseCommitLog(stdout: string): GitCommitInfo[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [
        sha,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
        subject,
      ] = line.split(COMMIT_FIELD_SEPARATOR);

      return {
        sha: sha ?? "",
        authorName: authorName ?? "",
        authorEmail: authorEmail ?? "",
        committerName: committerName ?? "",
        committerEmail: committerEmail ?? "",
        subject: subject ?? "",
      };
    })
    .filter((commit) => commit.sha.length > 0);
}

export async function getCommitHistory(
  repoPath: string,
  limit = 20,
): Promise<GitCommitInfo[]> {
  const format = [
    "%H",
    "%an",
    "%ae",
    "%cn",
    "%ce",
    "%s",
  ].join(COMMIT_FIELD_SEPARATOR);
  const { stdout } = await runGit(repoPath, [
    "log",
    `--format=${format}`,
    `-n`,
    String(limit),
  ]);

  return parseCommitLog(stdout);
}

export async function getLatestCommitInfo(
  repoPath: string,
): Promise<GitCommitInfo> {
  const history = await getCommitHistory(repoPath, 1);
  const latest = history[0];

  if (latest === undefined) {
    throw new Error("No commits found on the current branch");
  }

  return latest;
}

export function isSidecarCommit(commit: GitCommitInfo): boolean {
  const normalizedSubject = commit.subject.trim().toLowerCase();
  const normalizedAuthorName = commit.authorName.trim().toLowerCase();
  const normalizedAuthorEmail = commit.authorEmail.trim().toLowerCase();
  const normalizedCommitterName = commit.committerName.trim().toLowerCase();
  const normalizedCommitterEmail = commit.committerEmail.trim().toLowerCase();

  return (
    normalizedSubject.startsWith("sidecar:") ||
    normalizedAuthorName.includes("sidecar") ||
    normalizedAuthorEmail.includes("sidecar") ||
    normalizedCommitterName.includes("sidecar") ||
    normalizedCommitterEmail.includes("sidecar")
  );
}

export async function countConsecutiveSidecarCommits(
  repoPath: string,
): Promise<number> {
  const history = await getCommitHistory(repoPath, 20);
  let count = 0;

  for (const commit of history) {
    if (!isSidecarCommit(commit)) {
      break;
    }
    count += 1;
  }

  return count;
}

export function assertCanCreateSidecarCommit(input: CommitGuardInput): void {
  const maxSidecarCommits = input.maxSidecarCommits ?? 2;
  const latestIsSidecar = isSidecarCommit(input.latestCommit);

  if (!latestIsSidecar && input.allowHumanHead !== true) {
    throw new CommitGuardError(
      `Latest commit is from a human (${input.latestCommit.authorName}); refusing automatic Sidecar commit`,
    );
  }

  if (input.consecutiveSidecarCommits >= maxSidecarCommits) {
    throw new CommitGuardError(
      `Sidecar commit cap reached (${input.consecutiveSidecarCommits}/${maxSidecarCommits})`,
    );
  }
}

export function buildCommitArgs(
  message: string,
  sign: boolean,
): string[] {
  return sign
    ? ["commit", "-S", "-m", message]
    : ["commit", "-m", message];
}

export function buildPushArgs(
  branch: string,
  remote = "origin",
): string[] {
  return ["push", remote, `HEAD:${branch}`];
}

export async function isCommitSigningConfigured(
  repoPath: string,
): Promise<boolean> {
  if (
    /^(?:1|true|yes)$/i.test(process.env.SIDECAR_SIGN_COMMITS ?? "") ||
    (process.env.SIDECAR_GPG_SIGNING_KEY ?? "").trim().length > 0
  ) {
    return true;
  }

  const gpgSign = await runGit(
    repoPath,
    ["config", "--get", "commit.gpgsign"],
    true,
  );
  if (/^(?:1|true|yes)$/i.test(gpgSign.stdout.trim())) {
    return true;
  }

  const signingKey = await runGit(
    repoPath,
    ["config", "--get", "user.signingkey"],
    true,
  );
  return signingKey.stdout.trim().length > 0;
}

export async function branchExists(
  repoPath: string,
  branch: string,
): Promise<boolean> {
  const result = await runGit(
    repoPath,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    true,
  );
  return result.exitCode === 0;
}

export async function listUntrackedFiles(repoPath: string): Promise<string[]> {
  const { stdout } = await runGit(repoPath, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);

  return stdout
    .split("\0")
    .filter((path) => path.length > 0 && !isSidecarRuntimePath(path))
    .sort(compareStrings);
}

export async function createBranchIsolation(
  repoPath: string,
  issueId: string,
): Promise<GitAttemptSnapshot> {
  await assertCleanWorkingTree(repoPath);

  const baseBranch = await getCurrentBranch(repoPath);
  const baseCommit = await getHeadCommit(repoPath);
  const branch = getAttemptBranchName(issueId);

  if (await branchExists(repoPath, branch)) {
    throw new Error(`Attempt branch already exists: ${branch}`);
  }

  const untrackedBefore = await listUntrackedFiles(repoPath);
  await runGit(repoPath, ["switch", "-c", branch, baseCommit]);

  return {
    repoPath,
    issueId,
    branch,
    baseBranch,
    baseCommit,
    untrackedBefore,
  };
}

export async function switchBranch(
  repoPath: string,
  branch: string,
): Promise<void> {
  await runGit(repoPath, ["switch", branch]);
}

export async function commitAll(
  repoPath: string,
  message: string,
  options: { sign?: boolean | undefined } = {},
): Promise<string> {
  // Keep Sidecar's runtime state out of a fix commit, even in a repo whose
  // .gitignore predates `sidecar init`. `git add` respects .gitignore, and the
  // cached remove drops anything it staged for the runtime directories.
  await runGit(repoPath, ["add", "--all"]);
  // Unstage runtime paths without removing tracked repo files such as
  // runs/.gitkeep or runs/README.md from the commit/index.
  await runGit(repoPath, [
    "reset",
    "-q",
    "--",
    "runs",
    ".sidecar/state",
    ".sidecar/memory",
    ".sidecar/logs",
  ]);
  const sign =
    options.sign ?? (await isCommitSigningConfigured(repoPath));
  await runGit(repoPath, buildCommitArgs(message, sign));
  return getHeadCommit(repoPath);
}

export async function pushBranchNormally(
  repoPath: string,
  branch: string,
  remote = "origin",
): Promise<void> {
  await runGit(repoPath, buildPushArgs(branch, remote));
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }

  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split(/\r?\n/).length;
}

function parseNumstat(stdout: string): DiffFileStat[] {
  const files: DiffFileStat[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue;
    }

    const parts = line.split("\t");
    const addedRaw = parts[0] ?? "0";
    const deletedRaw = parts[1] ?? "0";
    const filePath = parts.slice(2).join("\t").trim();

    if (filePath.length === 0) {
      continue;
    }

    const binary = addedRaw === "-" || deletedRaw === "-";
    const linesAdded = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const linesDeleted = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;

    files.push({ path: filePath, linesAdded, linesDeleted, binary });
  }

  return files;
}

export async function getDiffStats(
  repoPath: string,
  baseRef = "HEAD",
): Promise<DiffStats> {
  const { stdout } = await runGit(repoPath, ["diff", "--numstat", baseRef]);
  const files = parseNumstat(stdout);

  for (const relativePath of await listUntrackedFiles(repoPath)) {
    const absolutePath = join(repoPath, relativePath);

    if (!existsSync(absolutePath)) {
      continue;
    }

    const buffer = readFileSync(absolutePath);
    const binary = buffer.includes(0);
    const linesAdded = binary ? 0 : countLines(buffer.toString("utf8"));

    files.push({
      path: relativePath,
      linesAdded,
      linesDeleted: 0,
      binary,
    });
  }

  files.sort((left, right) => left.path.localeCompare(right.path));

  return {
    filesChanged: files.length,
    linesAdded: files.reduce((total, file) => total + file.linesAdded, 0),
    linesDeleted: files.reduce((total, file) => total + file.linesDeleted, 0),
    files,
  };
}

async function listChangedTrackedPaths(
  repoPath: string,
  baseCommit: string,
): Promise<string[]> {
  const [working, staged] = await Promise.all([
    runGit(repoPath, ["diff", "--name-only", baseCommit]),
    runGit(repoPath, ["diff", "--cached", "--name-only", baseCommit]),
  ]);

  return Array.from(
    new Set(
      [...working.stdout.split(/\r?\n/), ...staged.stdout.split(/\r?\n/)]
        .map((path) => path.trim())
        .filter((path) => path.length > 0),
    ),
  ).sort(compareStrings);
}

async function pathExistsInCommit(
  repoPath: string,
  commit: string,
  filePath: string,
): Promise<boolean> {
  const result = await runGit(
    repoPath,
    ["cat-file", "-e", `${commit}:${filePath}`],
    true,
  );
  return result.exitCode === 0;
}

export async function resetAttemptToBase(
  snapshot: GitAttemptSnapshot,
): Promise<void> {
  const {
    repoPath,
    branch,
    baseBranch,
    baseCommit,
    untrackedBefore,
  } = snapshot;

  const currentBranch = await getCurrentBranch(repoPath);

  if (currentBranch !== branch && currentBranch !== baseBranch) {
    throw new Error(
      `Refusing rollback while on unexpected branch: ${currentBranch}`,
    );
  }

  const changedTrackedPaths = await listChangedTrackedPaths(
    repoPath,
    baseCommit,
  );

  for (const filePath of changedTrackedPaths) {
    if (await pathExistsInCommit(repoPath, baseCommit, filePath)) {
      await runGit(repoPath, [
        "restore",
        "--source",
        baseCommit,
        "--staged",
        "--worktree",
        "--",
        filePath,
      ]);
    } else {
      await runGit(
        repoPath,
        ["rm", "-f", "--cached", "--ignore-unmatch", "--", filePath],
        true,
      );
      rmSync(join(repoPath, filePath), { force: true });
    }
  }

  const preservedUntracked = new Set(untrackedBefore);

  for (const relativePath of await listUntrackedFiles(repoPath)) {
    if (!preservedUntracked.has(relativePath)) {
      rmSync(join(repoPath, relativePath), { force: true });
    }
  }

  const status = await runGit(repoPath, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  const remaining = status.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const unexpected = remaining.filter((line) => {
    if (!line.startsWith("?? ")) {
      return true;
    }

    const filePath = line.slice(3).trim();
    return (
      !preservedUntracked.has(filePath) && !isSidecarRuntimePath(filePath)
    );
  });

  if (unexpected.length > 0) {
    throw new Error(
      `Rollback verification failed; unexpected working tree entries: ${unexpected.join(", ")}`,
    );
  }
}

export async function rollbackAttempt(
  snapshot: GitAttemptSnapshot,
): Promise<void> {
  const {
    repoPath,
    branch,
    baseBranch,
  } = snapshot;

  await resetAttemptToBase(snapshot);

  if ((await getCurrentBranch(repoPath)) === branch) {
    await switchBranch(repoPath, baseBranch);
  }
}

export async function deleteAttemptBranch(
  repoPath: string,
  branch: string,
): Promise<boolean> {
  if (!(await branchExists(repoPath, branch))) {
    return false;
  }

  await runGit(repoPath, ["branch", "-d", branch]);
  return true;
}

export async function abortAttempt(
  snapshot: GitAttemptSnapshot,
): Promise<{ rollbackConfirmed: boolean }> {
  await rollbackAttempt(snapshot);
  await deleteAttemptBranch(snapshot.repoPath, snapshot.branch);
  return { rollbackConfirmed: true };
}
