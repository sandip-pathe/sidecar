import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import {
  abortAttempt,
  assertCanCreateSidecarCommit,
  branchExists,
  buildCommitArgs,
  buildPushArgs,
  createBranchIsolation,
  deleteAttemptBranch,
  countConsecutiveSidecarCommits,
  getCurrentBranch,
  getLatestCommitInfo,
  getDiffStats,
  isSidecarCommit,
  isSidecarRuntimePath,
  rollbackAttempt,
} from "../src/git.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryRepos: string[] = [];

async function createGitRepo(): Promise<string> {
  const repoPath = createTempDir("sidecar-git-");
  temporaryRepos.push(repoPath);

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "human@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Human Test"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "core.autocrlf", "false"], {
    cwd: repoPath,
  });
  writeRepoFile(repoPath, "src/a.ts", "export const a = 1;\n");
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });

  return repoPath;
}

afterEach(() => {
  for (const repoPath of temporaryRepos.splice(0)) {
    cleanupTempDir(repoPath);
  }
});

describe("git isolation and rollback", () => {
  it("aborts on a dirty working tree by default", async () => {
    const repoPath = await createGitRepo();
    writeRepoFile(repoPath, "dirty.txt", "uncommitted\n");

    await expect(createBranchIsolation(repoPath, "issue-dirty")).rejects.toThrow(
      "dirty working tree",
    );
  });

  it("ignores Sidecar runtime artifacts when checking cleanliness", async () => {
    const repoPath = await createGitRepo();
    writeRepoFile(
      repoPath,
      "runs/overnight-1/state.json",
      "{}\n",
    );
    writeRepoFile(repoPath, "runs/sidecar-2026-12-22.log", "log\n");
    writeRepoFile(repoPath, ".sidecar/state/crash-run.json", "{}\n");
    writeRepoFile(repoPath, ".sidecar/logs/run.log", "log\n");

    const snapshot = await createBranchIsolation(repoPath, "issue-runtime");

    expect(snapshot.branch).toBe("sidecar/issue-runtime");
    expect(await getCurrentBranch(repoPath)).toBe("sidecar/issue-runtime");
  });

  it("does not commit Sidecar runtime artifacts into a fix branch", async () => {
    const repoPath = await createGitRepo();
    const snapshot = await createBranchIsolation(repoPath, "issue-clean-commit");
    writeRepoFile(repoPath, "runs/overnight-1/state.json", "{}\n");
    writeRepoFile(repoPath, "src/a.ts", "export const a = 2;\n");

    const { commitAll } = await import("../src/git.js");
    await commitAll(repoPath, "fix: change a");
    const committed = await execa(
      "git",
      ["show", "--name-only", "--pretty=format:", "HEAD"],
      { cwd: repoPath },
    );

    expect(committed.stdout).toContain("src/a.ts");
    expect(committed.stdout).not.toContain("runs/");
    expect(snapshot.baseCommit).not.toBe("");
  });

  it("keeps tracked runs files when committing a fix and switches back to main", async () => {
    const repoPath = await createGitRepo();
    writeRepoFile(repoPath, "runs/.gitkeep", "");
    writeRepoFile(repoPath, "runs/README.md", "# Runs\n");
    await execa("git", ["add", "runs"], { cwd: repoPath });
    await execa("git", ["commit", "-m", "track runs docs"], {
      cwd: repoPath,
    });
    const snapshot = await createBranchIsolation(repoPath, "issue-runs-docs");
    writeRepoFile(repoPath, "runs/sidecar-2026-12-22.log", "log\n");
    writeRepoFile(repoPath, "src/a.ts", "export const a = 2;\n");

    const { commitAll, switchBranch } = await import("../src/git.js");
    await commitAll(repoPath, "fix: change a");
    const committed = await execa(
      "git",
      ["show", "--name-only", "--pretty=format:", "HEAD"],
      { cwd: repoPath },
    );

    expect(committed.stdout).toContain("src/a.ts");
    expect(committed.stdout).not.toContain("runs/");
    expect(existsSync(join(repoPath, "runs/.gitkeep"))).toBe(true);
    expect(existsSync(join(repoPath, "runs/README.md"))).toBe(true);

    await switchBranch(repoPath, snapshot.baseBranch);
    expect(await getCurrentBranch(repoPath)).toBe("main");
  });

  it("isolates on sidecar/<issue-id>, reports diff stats, and safely rolls back", async () => {
    const repoPath = await createGitRepo();
    const snapshot = await createBranchIsolation(repoPath, "issue-1");

    expect(snapshot.branch).toBe("sidecar/issue-1");
    expect(await getCurrentBranch(repoPath)).toBe("sidecar/issue-1");

    writeRepoFile(repoPath, "src/a.ts", "export const a = 2;\n");
    writeRepoFile(repoPath, "src/untracked.ts", "export const u = 1;\n");
    writeRepoFile(repoPath, "src/staged.ts", "export const s = 1;\n");
    await execa("git", ["add", "src/staged.ts"], { cwd: repoPath });

    const stats = await getDiffStats(repoPath, snapshot.baseCommit);

    expect(stats.filesChanged).toBe(3);
    expect(stats.files.map((file) => file.path)).toEqual([
      "src/a.ts",
      "src/staged.ts",
      "src/untracked.ts",
    ]);
    expect(stats.linesAdded).toBe(3);
    expect(stats.linesDeleted).toBe(1);

    const result = await abortAttempt(snapshot);

    expect(result.rollbackConfirmed).toBe(true);
    expect(readFileSync(join(repoPath, "src/a.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );
    expect(existsSync(join(repoPath, "src/untracked.ts"))).toBe(false);
    expect(existsSync(join(repoPath, "src/staged.ts"))).toBe(false);
    expect(await getCurrentBranch(repoPath)).toBe("main");
    expect(await branchExists(repoPath, "sidecar/issue-1")).toBe(false);
    expect(
      (await execa("git", ["status", "--porcelain"], { cwd: repoPath })).stdout,
    ).toBe("");
  });

  it("deletes only untracked files created by the attempt", async () => {
    const repoPath = await createGitRepo();
    const snapshot = await createBranchIsolation(repoPath, "issue-2");

    writeRepoFile(repoPath, "keep.txt", "pre-existing\n");
    snapshot.untrackedBefore = ["keep.txt"];
    writeRepoFile(repoPath, "attempt.txt", "attempt-created\n");

    await rollbackAttempt(snapshot);

    expect(existsSync(join(repoPath, "keep.txt"))).toBe(true);
    expect(existsSync(join(repoPath, "attempt.txt"))).toBe(false);
    expect(await getCurrentBranch(repoPath)).toBe("main");
    expect(await branchExists(repoPath, "sidecar/issue-2")).toBe(true);

    await deleteAttemptBranch(repoPath, "sidecar/issue-2");
    expect(await branchExists(repoPath, "sidecar/issue-2")).toBe(false);
  });

  it("builds signed commit and non-forced push commands", () => {
    expect(buildCommitArgs("sidecar: fix", true)).toEqual([
      "commit",
      "-S",
      "-m",
      "sidecar: fix",
    ]);

    const pushArgs = buildPushArgs("feature");

    expect(pushArgs).toEqual(["push", "origin", "HEAD:feature"]);
    expect(pushArgs).not.toContain("--force");
    expect(pushArgs).not.toContain("--force-with-lease");
    expect(pushArgs).not.toContain("--amend");
  });

  it("identifies Sidecar runtime paths with normalized separators", () => {
    expect(isSidecarRuntimePath("runs/overnight-1/state.json")).toBe(true);
    expect(isSidecarRuntimePath(".sidecar/state/crash-run.json")).toBe(true);
    expect(isSidecarRuntimePath(".sidecar/memory/notes.json")).toBe(true);
    expect(isSidecarRuntimePath(".sidecar/logs/run.log")).toBe(true);

    expect(isSidecarRuntimePath("runs\\overnight-1.log")).toBe(true);
    expect(isSidecarRuntimePath(".\\.sidecar\\logs\\run.log")).toBe(true);
    expect(isSidecarRuntimePath("./runs/report.md")).toBe(true);

    expect(isSidecarRuntimePath("src/git.ts")).toBe(false);
    expect(isSidecarRuntimePath("docs/runs-guide.md")).toBe(false);
    expect(isSidecarRuntimePath(".sidecar/config.json")).toBe(false);
    expect(isSidecarRuntimePath("runstate/overnight.log")).toBe(false);
  });

  it("identifies Sidecar commits and enforces the two-commit cap", async () => {
    const repoPath = await createGitRepo();

    await execa(
      "git",
      ["commit", "--allow-empty", "-m", "sidecar: first fix"],
      { cwd: repoPath },
    );
    await execa(
      "git",
      ["commit", "--allow-empty", "-m", "sidecar: second fix"],
      { cwd: repoPath },
    );

    const latest = await getLatestCommitInfo(repoPath);
    const consecutive = await countConsecutiveSidecarCommits(repoPath);

    expect(isSidecarCommit(latest)).toBe(true);
    expect(consecutive).toBe(2);
    expect(() =>
      assertCanCreateSidecarCommit({
        latestCommit: latest,
        consecutiveSidecarCommits: consecutive,
      }),
    ).toThrow("Sidecar commit cap reached (2/2)");
  });

  it("refuses to continue after a human commit unless explicitly allowed", async () => {
    const repoPath = await createGitRepo();
    const latest = await getLatestCommitInfo(repoPath);

    expect(() =>
      assertCanCreateSidecarCommit({
        latestCommit: latest,
        consecutiveSidecarCommits: 0,
      }),
    ).toThrow("Latest commit is from a human");

    expect(() =>
      assertCanCreateSidecarCommit({
        latestCommit: latest,
        consecutiveSidecarCommits: 0,
        allowHumanHead: true,
      }),
    ).not.toThrow();
  });
});
