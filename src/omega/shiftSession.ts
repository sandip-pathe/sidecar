import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { writeJsonAtomic } from "../state.js";

const ShiftSessionSchema = z.object({
  shiftId: z.string(),
  repoPath: z.string(),
  startedAt: z.string(),
  hours: z.number().positive(),
  intervalMin: z.number().nonnegative(),
  cyclesCompleted: z.number().int().nonnegative(),
  status: z.enum(["running", "stopped", "completed"]),
  updatedAt: z.string(),
  stopReason: z.string().optional(),
});

export type ShiftSession = z.infer<typeof ShiftSessionSchema>;

function shiftSessionsDir(repoPath: string): string {
  return join(resolve(repoPath), ".sidecar", "state", "shifts");
}

function loadShiftSessionFile(filePath: string): ShiftSession | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return ShiftSessionSchema.parse(parsed);
  } catch {
    return null;
  }
}

export function findResumableShiftSession(
  repoPath: string,
): ShiftSession | null {
  const resolvedRepo = resolve(repoPath);
  if (!existsSync(resolvedRepo)) {
    return null;
  }
  const directory = shiftSessionsDir(resolvedRepo);
  if (!existsSync(directory)) {
    return null;
  }
  const sessions = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => loadShiftSessionFile(join(directory, name)))
    .filter((session): session is ShiftSession => session !== null)
    .filter(
      (session) =>
        session.status !== "completed" &&
        resolve(session.repoPath) === resolvedRepo,
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  return sessions[0] ?? null;
}

export function saveShiftSession(
  repoPath: string,
  session: ShiftSession,
): void {
  const resolvedRepo = resolve(repoPath);
  if (!existsSync(resolvedRepo)) {
    return;
  }
  writeJsonAtomic(
    join(shiftSessionsDir(resolvedRepo), `${session.shiftId}.json`),
    ShiftSessionSchema.parse(session),
  );
}
