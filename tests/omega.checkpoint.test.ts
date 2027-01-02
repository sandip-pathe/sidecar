import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import {
  CheckpointStore,
  SIDECAR_GIT_EXCLUDES,
  createRunCheckpoint,
  ensureGitExcluded,
  findLatestIncompleteCheckpoint,
  getIssueProgress,
  getRunCheckpointPath,
  hasCompletedStep,
  listRunCheckpoints,
  loadRunCheckpoint,
  stepProgress,
  upsertIssueProgress,
} from "../src/omega/checkpoint.js";
import { SidecarOmegaMemory } from "../src/omega/memory.js";
import type { IssueItem } from "../src/types.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-checkpoint-");
  temporaryDirs.push(root);
  return root;
}

const issue: IssueItem = {
  id: "issue-1",
  filePath: "src/a.ts",
  line: 1,
  category: "slop",
  ruleId: "todo_fixme_stub",
  message: "TODO marker",
  status: "pending",
  source: "local",
};

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("crash-safe checkpoint store and Omega memory", () => {
  it("atomically persists queue, steps, and crash recovery to disk and Omega memory", async () => {
    const repoPath = createTempRoot();
    await execa("git", ["init", "-b", "main"], { cwd: repoPath });
    const memory = new SidecarOmegaMemory(
      join(repoPath, ".sidecar", "memory", "run-1.json"),
    );
    const store = new CheckpointStore({
      repoPath,
      runId: "run-1",
      memory,
    });
    let checkpoint = createRunCheckpoint({
      runId: "run-1",
      shiftId: "shift-1",
      repoPath,
      workerMode: "tirion",
      now: "2026-12-22T00:00:00.000Z",
    });
    checkpoint = await store.initialize(checkpoint);

    expect(existsSync(getRunCheckpointPath(repoPath, "run-1"))).toBe(true);
    expect(existsSync(`${getRunCheckpointPath(repoPath, "run-1")}.tmp`)).toBe(
      false,
    );
    const exclude = readFileSync(
      join(repoPath, ".git", "info", "exclude"),
      "utf8",
    );
    for (const pattern of SIDECAR_GIT_EXCLUDES) {
      expect(exclude).toContain(pattern);
    }
    ensureGitExcluded(repoPath);

    checkpoint = await store.recordQueue(checkpoint, [issue]);
    checkpoint = await store.recordStep(checkpoint, {
      step: "scouted",
      status: "completed",
      nextStep: "branch_ready",
      evidence: "queued=1",
    });
    checkpoint = await store.recordStep(checkpoint, {
      step: "branch_ready",
      status: "completed",
      issueId: issue.id,
      nextStep: "mechanic_fixing",
      evidence: "sidecar/issue-1",
    });
    checkpoint = upsertIssueProgress(
      checkpoint,
      issue.id,
      { status: "branch_ready" },
      "2026-12-22T00:00:30.000Z",
    );
    checkpoint = await store.save({
      ...checkpoint,
      currentIssueId: issue.id,
    });

    const loaded = loadRunCheckpoint(repoPath, "run-1");
    expect(loaded?.queue).toHaveLength(1);
    expect(loaded?.currentStep).toBe("mechanic_fixing");
    expect(hasCompletedStep(loaded ?? checkpoint, "branch_ready", issue.id)).toBe(
      true,
    );
    expect(getIssueProgress(loaded ?? checkpoint, issue.id)?.status).toBe(
      "branch_ready",
    );
    expect(listRunCheckpoints(repoPath)).toHaveLength(1);
    expect(findLatestIncompleteCheckpoint(repoPath)?.runId).toBe("run-1");
    expect(stepProgress("reported")).toEqual({
      stepIndex: 8,
      totalSteps: 8,
    });

    const records = await memory.list();
    expect(records.length).toBeGreaterThanOrEqual(3);
    expect(records.some((record) => record.tags.includes("queue"))).toBe(true);
    expect(records.some((record) => record.tags.includes("step"))).toBe(true);
    const reloadedRecords = await new SidecarOmegaMemory(memory.filePath).list();
    expect(reloadedRecords.length).toBeGreaterThanOrEqual(3);

    const stopped = await store.markStopped(
      checkpoint,
      "SIGTERM",
      "2026-12-22T00:01:00.000Z",
    );
    expect(stopped.checkpoint.status).toBe("stopped");
    expect(stopped.crash.step).toBe("mechanic_fixing");
    expect(stopped.crash.stoppedAt).toBe("2026-12-22T00:01:00.000Z");

    const resumed = await store.markResumed(
      stopped.checkpoint,
      "2026-12-22T00:02:00.000Z",
    );
    expect(resumed.checkpoint.status).toBe("running");
    expect(resumed.crash.resumedAt).toBe("2026-12-22T00:02:00.000Z");
    expect(resumed.checkpoint.crashRecovery).toHaveLength(1);

    await store.save({
      ...resumed.checkpoint,
      status: "completed",
    });
    expect(findLatestIncompleteCheckpoint(repoPath)).toBeNull();
  });
});
