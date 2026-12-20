import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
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

export function writeJsonAtomic(filePath: string, value: unknown): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });

  const temporaryPath = `${filePath}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;

  try {
    writeFileSync(temporaryPath, serialized, "utf8");
    renameSync(temporaryPath, filePath);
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
    return this.load().filter((lesson) => {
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
    });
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
