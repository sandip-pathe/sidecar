import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redact.js";
import {
  FileShiftMemory,
  acquireShiftLock,
  appendEvent,
  createInitialShiftState,
  getCheckpointPath,
  getEventsPath,
  getMemoryPath,
  loadCheckpoint,
  readEvents,
  releaseShiftLock,
  saveCheckpoint,
  writeJsonAtomic,
} from "../src/state.js";
import type { ShiftState } from "../src/types.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];

function createRunDir(): string {
  const runDir = createTempDir("sidecar-state-");
  temporaryDirs.push(runDir);
  return runDir;
}

afterEach(() => {
  for (const runDir of temporaryDirs.splice(0)) {
    cleanupTempDir(runDir);
  }
});

describe("state", () => {
  it("atomically checkpoints and resumes from the saved issue state", () => {
    const runDir = createRunDir();
    const initialState = createInitialShiftState({
      shiftId: "shift-1",
      repoPath: "D:/repo",
      model: "test-model",
      now: "2026-12-19T12:00:00.000Z",
      issues: [
        {
          id: "issue-1",
          filePath: "src/a.ts",
          line: 3,
          category: "lint",
          ruleId: "no-example",
          message: "Example lint issue",
          status: "pending",
        },
      ],
    });

    saveCheckpoint(runDir, initialState);

    expect(existsSync(`${getCheckpointPath(runDir)}.tmp`)).toBe(false);
    expect(loadCheckpoint(runDir)?.issues[0]?.status).toBe("pending");

    appendEvent(runDir, {
      type: "issue_started",
      issueId: "issue-1",
      data: { attempt: 1 },
    });

    const loaded = loadCheckpoint(runDir);

    expect(loaded).not.toBeNull();

    if (loaded === null) {
      throw new Error("Expected checkpoint to load");
    }

    const resumed: ShiftState = {
      ...loaded,
      updatedAt: "2026-12-19T12:01:00.000Z",
      issues: loaded.issues.map((issue) =>
        issue.id === "issue-1" ? { ...issue, status: "fixed" } : issue,
      ),
    };

    saveCheckpoint(runDir, resumed);

    const afterRestart = loadCheckpoint(runDir);

    expect(afterRestart?.issues[0]?.status).toBe("fixed");
    expect(afterRestart?.updatedAt).toBe("2026-12-19T12:01:00.000Z");
    expect(afterRestart !== null && "memory" in afterRestart).toBe(false);
    expect(readEvents(runDir)).toHaveLength(1);
    expect(readEvents(runDir)[0]?.data).toEqual({ attempt: 1 });
  });

  it("writes JSON atomically and releases shift locks only for the owning pid", () => {
    const runDir = createRunDir();
    const target = join(runDir, "nested", "value.json");

    writeJsonAtomic(target, { ok: true });

    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ok: true });
    expect(existsSync(`${target}.tmp`)).toBe(false);

    const lock = acquireShiftLock(runDir);
    expect(existsSync(lock.lockPath)).toBe(true);

    releaseShiftLock({ lockPath: lock.lockPath, pid: lock.pid + 1 });
    expect(existsSync(lock.lockPath)).toBe(true);

    releaseShiftLock({ lockPath: lock.lockPath, pid: lock.pid });
    expect(existsSync(lock.lockPath)).toBe(false);

    releaseShiftLock({ lockPath: lock.lockPath });
    expect(existsSync(lock.lockPath)).toBe(false);
  });

  it("appends events and redacts common secret patterns from logs", () => {
    const runDir = createRunDir();

    appendEvent(runDir, {
      type: "llm_prompt",
      data: {
        prompt:
          "key fw_abc123 and sk-xyz and Authorization: Bearer token123",
        nested: ["fw_nested_secret"],
      },
    });
    appendEvent(runDir, {
      type: "issue_finished",
      issueId: "issue-1",
      data: { ok: true },
    });

    const rawLog = readFileSync(getEventsPath(runDir), "utf8");
    const events = readEvents(runDir);

    expect(rawLog).not.toContain("fw_abc123");
    expect(rawLog).not.toContain("sk-xyz");
    expect(rawLog).not.toContain("token123");
    expect(rawLog).not.toContain("fw_nested_secret");
    expect(events).toHaveLength(2);
    expect(events[0]?.data.prompt).toBe(
      "key [REDACTED] and [REDACTED] and Authorization: Bearer [REDACTED]",
    );
    expect(events[0]?.data.nested).toEqual(["[REDACTED]"]);
    expect(redactSecrets("fw_123 sk-456 Bearer abc.def")).toBe(
      "[REDACTED] [REDACTED] Bearer [REDACTED]",
    );
  });

  it("stores ShiftMemory in memory.json without duplicating it in ShiftState", () => {
    const runDir = createRunDir();
    const memory = new FileShiftMemory(runDir);

    expect(memory.load()).toEqual([]);

    memory.addLesson({
      id: "lesson-1",
      scope: "src/a.ts",
      lesson: "Use .js extension on ESM imports",
      hits: 0,
    });
    memory.recordHit("lesson-1");
    memory.addLesson({
      id: "lesson-1",
      scope: "src/a.ts",
      lesson: "Duplicate should be ignored",
      hits: 0,
    });

    const reloaded = new FileShiftMemory(runDir).load();
    const state = createInitialShiftState({
      shiftId: "shift-memory",
      repoPath: "D:/repo",
      model: "test-model",
    });

    expect(existsSync(getMemoryPath(runDir))).toBe(true);
    expect(existsSync(`${getMemoryPath(runDir)}.tmp`)).toBe(false);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.hits).toBe(1);
    expect(reloaded[0]?.lesson).toBe("Use .js extension on ESM imports");
    expect("memory" in state).toBe(false);
  });

  it("scopes recalled lessons by filePath and symbol", () => {
    const runDir = createRunDir();
    const memory = new FileShiftMemory(runDir);

    memory.addLesson({
      id: "file-symbol",
      scope: "src/a.ts",
      lesson: "Only apply to helper in src/a.ts",
      hits: 0,
      filePath: "src/a.ts",
      symbol: "helper",
    });
    memory.addLesson({
      id: "file-only",
      scope: "src/b.ts",
      lesson: "Apply to any symbol in src/b.ts",
      hits: 0,
      filePath: "src/b.ts",
    });
    memory.addLesson({
      id: "other-file",
      scope: "src/c.ts",
      lesson: "Should not leak into src/a.ts",
      hits: 0,
      filePath: "src/c.ts",
    });

    const matchingIssue = {
      id: "issue-a",
      filePath: "src/a.ts",
      line: 1,
      category: "slop" as const,
      ruleId: "todo_fixme_stub",
      message: "TODO",
      status: "pending" as const,
      symbol: "helper",
    };
    const differentSymbolIssue = {
      ...matchingIssue,
      id: "issue-a-other",
      symbol: "other",
    };
    const differentFileIssue = {
      ...matchingIssue,
      id: "issue-b",
      filePath: "src/b.ts",
    };

    expect(memory.recall(matchingIssue).map((lesson) => lesson.id)).toEqual([
      "file-symbol",
    ]);
    expect(memory.recall(differentSymbolIssue)).toHaveLength(0);
    expect(memory.recall(differentFileIssue).map((lesson) => lesson.id)).toEqual(
      ["file-only"],
    );
  });
});
