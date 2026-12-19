import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import {
  abortAttempt,
  branchExists,
  createBranchIsolation,
  deleteAttemptBranch,
  getCurrentBranch,
  getDiffStats,
  rollbackAttempt,
} from "../src/git.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryRepos: string[] = [];

async function createGitRepo(): Promise<string> {
  const repoPath = createTempDir("sidecar-git-");
  temporaryRepos.push(repoPath);

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "sidecar@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Sidecar Test"], {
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
});
