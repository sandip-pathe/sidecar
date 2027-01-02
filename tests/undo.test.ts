import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { saveCheckpoint, createInitialShiftState, loadCheckpoint } from "../src/state.js";
import { undoFix } from "../src/undo.js";
import type { IssueItem, ShiftState } from "../src/types.js";
import { cleanupTempDir, createTempRepo, writeRepoFile } from "./helpers.js";

const tempDirs: string[] = [];

async function initRepo(): Promise<string> {
  const repo = createTempRepo("sidecar-undo-", {
    "src/a.ts": "export const value = 1;\n",
  });
  tempDirs.push(repo);
  await execa("git", ["init", "-b", "main"], { cwd: repo });
  await execa("git", ["config", "user.email", "human@example.com"], { cwd: repo });
  await execa("git", ["config", "user.name", "Human"], { cwd: repo });
  await execa("git", ["add", "."], { cwd: repo });
  await execa("git", ["commit", "-m", "initial"], { cwd: repo });
  return repo;
}

async function createFixBranch(
  repo: string,
  issueId: string,
  branch: string,
  content: string,
): Promise<string> {
  await execa("git", ["checkout", "-b", branch], { cwd: repo });
  writeRepoFile(repo, "src/a.ts", content);
  await execa("git", ["commit", "-am", `fix ${issueId}`], { cwd: repo });
  const sha = (await execa("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await execa("git", ["checkout", "main"], { cwd: repo });
  return sha;
}

function writeState(
  repo: string,
  shiftId: string,
  issueId: string,
  branch: string,
  commitSha: string,
): string {
  const issue: IssueItem = {
    id: issueId,
    filePath: "src/a.ts",
    line: 1,
    category: "slop",
    ruleId: "untested_export",
    message: "untested export",
    status: "fixed",
    symbol: "value",
  };
  const base: ShiftState = createInitialShiftState({
    repoPath: repo,
    shiftId,
    model: "test",
    issues: [issue],
  });
  const state: ShiftState = {
    ...base,
    fixedBranches: [
      {
        issueId,
        branch,
        commitSha,
        filesChanged: 1,
        costUsd: 0,
        latencyMs: 10,
        oracleResults: [],
      },
    ],
  };
  const runDir = join(repo, "runs", shiftId);
  saveCheckpoint(runDir, state);
  return runDir;
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  const result = await execa(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: repo, reject: false },
  );
  return result.exitCode === 0;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      cleanupTempDir(dir);
    }
  }
});

describe("undoFix", () => {
  it("deletes the latest Sidecar branch, resets the issue, and regenerates the report", async () => {
    const repo = await initRepo();
    const sha = await createFixBranch(
      repo,
      "issue-1",
      "sidecar/issue-1",
      "export const value = 2;\n",
    );
    const runDir = writeState(repo, "shift-undo", "issue-1", "sidecar/issue-1", sha);

    const result = await undoFix({ repoPath: repo });

    expect(result.action).toBe("deleted_branch");
    expect(result.stateUpdated).toBe(true);
    expect(result.branch).toBe("sidecar/issue-1");
    expect(await branchExists(repo, "sidecar/issue-1")).toBe(false);
    expect(result.report).toBeDefined();
    expect(existsSync(result.report?.markdownPath ?? "")).toBe(true);
    expect(readFileSync(result.report?.markdownPath ?? "", "utf8")).not.toContain(
      "sidecar/issue-1",
    );

    const saved = loadCheckpoint(runDir);
    expect(saved?.fixedBranches).toHaveLength(0);
    expect(saved?.issues[0]?.status).toBe("pending");
  });

  it("reverts a merged Sidecar commit when --revert is used", async () => {
    const repo = await initRepo();
    const sha = await createFixBranch(
      repo,
      "issue-2",
      "sidecar/issue-2",
      "export const value = 3;\n",
    );
    await execa("git", ["merge", "--no-ff", "sidecar/issue-2", "-m", "merge fix"], {
      cwd: repo,
    });

    const result = await undoFix({
      repoPath: repo,
      target: "sidecar/issue-2",
      revert: true,
    });

    expect(result.action).toBe("reverted_commit");
    expect(result.commitSha).toBe(sha);
    expect(
      readFileSync(join(repo, "src/a.ts"), "utf8").replace(/\r\n/g, "\n"),
    ).toBe("export const value = 1;\n");
    const subject = (await execa("git", ["log", "-1", "--format=%s"], { cwd: repo }))
      .stdout.trim();
    expect(subject).toContain("Revert");
  });

  it("refuses to delete non-Sidecar branches", async () => {
    const repo = await initRepo();
    await execa("git", ["branch", "feature/keep"], { cwd: repo });

    await expect(
      undoFix({ repoPath: repo, target: "feature/keep" }),
    ).rejects.toThrow(/Refusing to undo non-Sidecar branch/);
    expect(await branchExists(repo, "feature/keep")).toBe(true);
  });
});
