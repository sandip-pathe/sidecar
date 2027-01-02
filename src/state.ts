import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { redactValue } from "./redact.js";
import {
  MemoryLessonSchema,
  ShiftStateSchema,
} from "./types.js";
import type {
  BaselineSnapshot,
  IssueItem,
  MemoryLesson,
  ShiftState,
} from "./types.js";

const STATE_FILE = "state.json";
const EVENTS_FILE = "events.jsonl";
const MEMORY_FILE = "memory.json";
const LOCK_FILE = "shift.lock";
const DEFAULT_STALE_LOCK_MS = 6 * 60 * 60 * 1000;

export interface ShiftLock {
  lockPath: string;
  pid: number;
  acquiredAt: string;
  release(): void;
}

export interface ShiftLockOptions {
  now?: (() => Date) | undefined;
  staleMs?: number | undefined;
  pid?: number | undefined;
}

export function getLockPath(runDir: string): string {
  return join(runDir, LOCK_FILE);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockRecord {
  pid: number;
  acquiredAt: string;
}

function readLockRecord(lockPath: string): LockRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as { pid?: unknown; acquiredAt?: unknown };
      return {
        pid: typeof record.pid === "number" ? record.pid : -1,
        acquiredAt:
          typeof record.acquiredAt === "string"
            ? record.acquiredAt
            : new Date(0).toISOString(),
      };
    }
  } catch {
    // Corrupt or partially written lock is treated as stale.
    return null;
  }
  return null;
}

export function acquireShiftLock(
  runDir: string,
  options: ShiftLockOptions = {},
): ShiftLock {
  const clock = options.now ?? (() => new Date());
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const pid = options.pid ?? process.pid;
  mkdirSync(runDir, { recursive: true });
  const lockPath = getLockPath(runDir);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      const record: LockRecord = { pid, acquiredAt: clock().toISOString() };
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      return {
        lockPath,
        pid,
        acquiredAt: record.acquiredAt,
        release: () => releaseShiftLock({ lockPath, pid }),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const existing = readLockRecord(lockPath);
      const ageMs =
        existing === null
          ? Number.POSITIVE_INFINITY
          : clock().getTime() - new Date(existing.acquiredAt).getTime();
      const stale =
        existing === null ||
        !isProcessAlive(existing.pid) ||
        ageMs > staleMs;
      if (!stale) {
        throw new Error(
          `Shift directory is locked by pid ${existing?.pid ?? "unknown"} since ${existing?.acquiredAt ?? "unknown"}: ${runDir}`,
          { cause: error },
        );
      }
      rmSync(lockPath, { force: true });
    }
  }

  throw new Error(`Unable to acquire shift lock for ${runDir}`);
}

export function releaseShiftLock(input: {
  lockPath: string;
  pid?: number | undefined;
}): void {
  if (!existsSync(input.lockPath)) {
    return;
  }
  const existing = readLockRecord(input.lockPath);
  if (
    input.pid !== undefined &&
    existing !== null &&
    existing.pid !== input.pid
  ) {
    return;
  }
  rmSync(input.lockPath, { force: true });
}

export const ShiftEventSchema = z.object({
  type: z.string().min(1),
  timestamp: z.string().min(1),
  issueId: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
});
export type ShiftEvent = z.infer<typeof ShiftEventSchema>;

export interface ShiftEventInput {
  type: string;
  timestamp?: string | undefined;
  issueId?: string | undefined;
  data?: Record<string, unknown> | undefined;
}

const ShiftMemoryFileSchema = z.object({
  lessons: z.array(MemoryLessonSchema),
});

export interface ShiftMemory {
  readonly filePath: string;
  load(): MemoryLesson[];
  recall(issue: IssueItem): MemoryLesson[];
  record(lesson: MemoryLesson): MemoryLesson[];
  addLesson(lesson: MemoryLesson): MemoryLesson[];
  recordHit(lessonId: string): MemoryLesson[];
}

export interface CreateInitialShiftStateInput {
  shiftId: string;
  repoPath: string;
  model: string;
  now?: string | undefined;
  issues?: IssueItem[] | undefined;
  baseline?: BaselineSnapshot | undefined;
}

export function getCheckpointPath(runDir: string): string {
  return join(runDir, STATE_FILE);
}

export function getEventsPath(runDir: string): string {
  return join(runDir, EVENTS_FILE);
}

export function getMemoryPath(runDir: string): string {
  return join(runDir, MEMORY_FILE);
}

export function createInitialShiftState(
  input: CreateInitialShiftStateInput,
): ShiftState {
  const now = input.now ?? new Date().toISOString();
  const baseline: BaselineSnapshot = input.baseline ?? {
    failingTests: [],
    slopFingerprints: [],
    typecheckDiagnostics: [],
    lintDiagnostics: [],
    capturedAt: now,
  };

  return ShiftStateSchema.parse({
    shiftId: input.shiftId,
    repoPath: input.repoPath,
    startedAt: now,
    updatedAt: now,
    model: input.model,
    issues: input.issues ?? [],
    baseline,
    fixedBranches: [],
    slopCaught: [],
    quarantined: [],
    totals: {
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      memoryHits: 0,
      slopBlocked: 0,
    },
  });
}

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function renameWithRetry(fromPath: string, toPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(fromPath, toPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (
        code === undefined ||
        !TRANSIENT_RENAME_CODES.has(code) ||
        attempt >= 20
      ) {
        throw error;
      }

      // Windows briefly denies renaming over a file another process is
      // reading (test pollers, antivirus, indexers); retry short-circuits it.
      sleepSync(25);
    }
  }
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });

  const temporaryPath = `${filePath}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;

  try {
    writeFileSync(temporaryPath, serialized, "utf8");
    renameWithRetry(temporaryPath, filePath);
  } catch (error) {
    if (existsSync(temporaryPath)) {
      rmSync(temporaryPath, { force: true });
    }

    throw error;
  }
}

export function saveCheckpoint(runDir: string, state: ShiftState): ShiftState {
  const parsed = ShiftStateSchema.parse(state);
  writeJsonAtomic(getCheckpointPath(runDir), parsed);
  return parsed;
}

export function loadCheckpoint(runDir: string): ShiftState | null {
  const checkpointPath = getCheckpointPath(runDir);

  if (!existsSync(checkpointPath)) {
    return null;
  }

  const parsed: unknown = JSON.parse(readFileSync(checkpointPath, "utf8"));
  return ShiftStateSchema.parse(parsed);
}

export function appendEvent(
  runDir: string,
  input: ShiftEventInput,
): ShiftEvent {
  mkdirSync(runDir, { recursive: true });

  const event: ShiftEvent = {
    type: input.type,
    timestamp: input.timestamp ?? new Date().toISOString(),
    ...(input.issueId === undefined ? {} : { issueId: input.issueId }),
    data: input.data ?? {},
  };

  const redacted = ShiftEventSchema.parse(redactValue(event));
  appendFileSync(
    getEventsPath(runDir),
    `${JSON.stringify(redacted)}\n`,
    "utf8",
  );

  return redacted;
}

export function readEvents(runDir: string): ShiftEvent[] {
  const eventsPath = getEventsPath(runDir);

  if (!existsSync(eventsPath)) {
    return [];
  }

  return readFileSync(eventsPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => ShiftEventSchema.parse(JSON.parse(line) as unknown));
}

// Shared scoping rules so the legacy per-shift memory and the cross-run
// Omega memory recall the same lessons for the same issue.
export function lessonMatchesIssue(
  lesson: MemoryLesson,
  issue: IssueItem,
): boolean {
  const scope = lesson.scope.toLowerCase();
  const filePath = issue.filePath.toLowerCase();
  const ruleId = issue.ruleId.toLowerCase();
  const category = issue.category.toLowerCase();
  const lessonFilePath = lesson.filePath?.toLowerCase();
  const issueSymbol = issue.symbol?.toLowerCase();
  const lessonSymbol = lesson.symbol?.toLowerCase();

  if (
    lessonFilePath !== undefined &&
    filePath !== lessonFilePath &&
    !filePath.startsWith(`${lessonFilePath}/`)
  ) {
    return false;
  }

  if (
    lessonSymbol !== undefined &&
    (issueSymbol === undefined || issueSymbol !== lessonSymbol)
  ) {
    return false;
  }

  return (
    scope === "*" ||
    scope === category ||
    scope === ruleId ||
    filePath === scope ||
    filePath.startsWith(`${scope}/`) ||
    filePath.includes(scope)
  );
}

export class FileShiftMemory implements ShiftMemory {
  public readonly filePath: string;

  public constructor(runDir: string) {
    this.filePath = getMemoryPath(runDir);
  }

  public load(): MemoryLesson[] {
    if (!existsSync(this.filePath)) {
      return [];
    }

    const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
    return ShiftMemoryFileSchema.parse(parsed).lessons;
  }

  public recall(issue: IssueItem): MemoryLesson[] {
    return this.load().filter((lesson) => lessonMatchesIssue(lesson, issue));
  }

  public record(lesson: MemoryLesson): MemoryLesson[] {
    return this.addLesson(lesson);
  }

  public addLesson(lesson: MemoryLesson): MemoryLesson[] {
    const parsedLesson = MemoryLessonSchema.parse(lesson);
    const lessons = this.load();

    if (lessons.some((existing) => existing.id === parsedLesson.id)) {
      return lessons;
    }

    const updated = [...lessons, parsedLesson];
    this.save(updated);
    return updated;
  }

  public recordHit(lessonId: string): MemoryLesson[] {
    const lessons = this.load();
    let found = false;

    const updated = lessons.map((lesson) => {
      if (lesson.id !== lessonId) {
        return lesson;
      }

      found = true;
      return { ...lesson, hits: lesson.hits + 1 };
    });

    if (!found) {
      throw new Error(`Memory lesson not found: ${lessonId}`);
    }

    this.save(updated);
    return updated;
  }

  private save(lessons: MemoryLesson[]): void {
    writeJsonAtomic(this.filePath, { lessons });
  }
}
