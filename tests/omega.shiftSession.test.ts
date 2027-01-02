import { afterEach, describe, expect, it } from "vitest";
import {
  findResumableShiftSession,
  saveShiftSession,
  type ShiftSession,
} from "../src/omega/shiftSession.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) cleanupTempDir(directory);
});

function tempRepo(prefix: string): string {
  const repoPath = createTempDir(prefix);
  temporaryDirs.push(repoPath);
  return repoPath;
}

function makeSession(
  repoPath: string,
  overrides: Partial<ShiftSession> = {},
): ShiftSession {
  return {
    shiftId: "shift-1",
    repoPath,
    startedAt: "2026-12-22T01:00:00.000Z",
    hours: 6,
    intervalMin: 30,
    cyclesCompleted: 1,
    status: "running",
    updatedAt: "2026-12-22T01:30:00.000Z",
    ...overrides,
  };
}

describe("shift session persistence and resumption", () => {
  it("returns null when the repo or shifts directory is missing", () => {
    const repoPath = tempRepo("sidecar-shift-missing-");
    expect(findResumableShiftSession(repoPath)).toBeNull();
    expect(findResumableShiftSession(`${repoPath}/absent`)).toBeNull();
  });

  it("saves a session and returns the latest resumable one", () => {
    const repoPath = tempRepo("sidecar-shift-save-");
    const otherRepo = tempRepo("sidecar-shift-other-");
    saveShiftSession(repoPath, makeSession(repoPath, { shiftId: "older" }));
    saveShiftSession(repoPath, makeSession(repoPath, {
      shiftId: "newer",
      status: "stopped",
      updatedAt: "2026-12-22T03:00:00.000Z",
    }));
    saveShiftSession(repoPath, makeSession(repoPath, { shiftId: "done", status: "completed" }));
    saveShiftSession(repoPath, makeSession(repoPath, { shiftId: "foreign", repoPath: otherRepo }));
    writeRepoFile(repoPath, ".sidecar/state/shifts/corrupt.json", "{bad");
    expect(findResumableShiftSession(repoPath)).toMatchObject({ shiftId: "newer", status: "stopped" });
  });
});
